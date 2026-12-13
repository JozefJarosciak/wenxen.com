// === XENFT INTEGRATION (scan DB only) ===
// Uses a separate IndexedDB "DB_Xenft".
// Exposes: window.xenft = { openDB, getAll, scan, CONTRACT_ADDRESS }

// Helper function to get chain prefix for database names
function getChainPrefix(chain) {
  const prefixMap = {
    'ETHEREUM': 'ETH',
    'BASE': 'BASE',
    'AVALANCHE': 'AVAX',
    'BSC': 'BSC',
    'MOONBEAM': 'GLMR',
    'POLYGON': 'POL',
    'OPTIMISM': 'OPT'
  };
  return prefixMap[chain] || 'ETH';
}

(function(){
  const XENFT_DEBUG = false;
  const debugLog = (...args) => {
    if (XENFT_DEBUG || window.DEBUG_XENFT) console.log(...args);
  };

  const FALLBACK_CONTRACT_ADDRESS = "0x0a252663DBCc0b073063D6420a40319e438Cfa59";
  const getContractAddress = () =>
    window.chainManager?.getContractAddress('XENFT_TORRENT') ||
    window.appConfig?.contracts?.XENFT_TORRENT ||
    FALLBACK_CONTRACT_ADDRESS;
  const getDefaultRpc = () =>
    window.chainManager?.getCurrentConfig?.()?.rpcUrls?.default ||
    window.appConfig?.rpc?.DEFAULT_RPC ||
    "https://ethereum-rpc.publicnode.com";



  // --- helpers from user's code ---
  function formatLocalDate(date) {
    const options = { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' };
    return date.toLocaleString("en-US", options).replace(/\s[A-Z]{3,4}$/, "");
  }
  function formatUTCDate(date) {
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${months[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()} ${String(date.getUTCHours()).padStart(2,'0')}:${String(date.getUTCMinutes()).padStart(2,'0')} UTC`;
  }
  function getLocalDateString(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  function decodeMintInfo(infoStr) {
    let info = BigInt(infoStr);
    const nftNames = ['Ruby', 'Opal', 'Topaz', 'Emerald', 'Aquamarine', 'Sapphire', 'Amethyst', 'Xenturion', 'Limited', 'Rare', 'Epic', 'Legendary', 'Exotic', 'Xunicorn'];
    const getMapping = (shift, bits) => Number((info >> BigInt(shift)) & ((BigInt(1) << BigInt(bits)) - BigInt(1)));
    let mappings = {
      term: getMapping(240, 16),
      maturityTs: getMapping(176, 64),
      rank: getMapping(48, 128),
      amp: getMapping(32, 16),
      eaa: getMapping(16, 16),
      nftClass: getMapping(8, 8) & 0x3F,
      redeemed: getMapping(0, 8)
    };
    mappings.apex = mappings.nftClass > 8;
    mappings.limited = mappings.nftClass === 8;
    mappings.collector = !mappings.apex && !mappings.limited;
    mappings.nftClass = mappings.limited ? "Limited" : (mappings.nftClass < nftNames.length ? nftNames[mappings.nftClass] : "Unknown");
    return mappings;
  }
  function extractTokenData(tokenUri) {
    if (tokenUri && tokenUri.startsWith("data:application/json;base64,")) {
      const base64Data = tokenUri.split(",")[1];
      try { return JSON.parse(atob(base64Data)); } catch { return {}; }
    }
    return {};
  }

  // --- INDEXEDDB ---
  const DB_VERSION = 5;

  function ensureSummaryStores(db, tx) {
    const createIndexedStore = (storeName, indexes = []) => {
      let store = null;
      if (!db.objectStoreNames.contains(storeName)) {
        store = db.createObjectStore(storeName, { keyPath: "id" });
      } else if (tx) {
        try { store = tx.objectStore(storeName); } catch (_) {}
      }
      if (store) {
        for (const [indexName, keyPath] of indexes) {
          if (!store.indexNames.contains(indexName)) {
            store.createIndex(indexName, keyPath, { unique: false });
          }
        }
      }
    };
    createIndexedStore('summaryByType', [['byType', 'type']]);
    createIndexedStore('summaryByStatus', [['byType', 'type'], ['byStatus', 'status']]);
    createIndexedStore('summaryByDay', [['byDate', 'date'], ['byType', 'type']]);
    createIndexedStore('summaryByOwner', [['byOwner', 'owner'], ['byType', 'type']]);
    if (!db.objectStoreNames.contains('summaryMetadata')) {
      db.createObjectStore('summaryMetadata', { keyPath: "id" });
    }
  }

  function openDB() {
    return new Promise((resolve, reject) => {
      // Get chain-specific database name
      const currentChain = window.chainManager?.getCurrentChain?.() || 'ETHEREUM';
      const dbName = window.chainManager?.getDatabaseName?.('xenft', currentChain) || `${getChainPrefix(currentChain)}_DB_Xenft`;
      
      const request = indexedDB.open(dbName, DB_VERSION);
      request.onupgradeneeded = event => {
        const db = event.target.result;
        const tx = event.target.transaction;
        if (!db.objectStoreNames.contains("xenfts")) {
          const store = db.createObjectStore("xenfts", { keyPath: "Xenft_id" });
          store.createIndex("byTokenId", "tokenId", { unique: false });
        } else if (tx) {
          const store = tx.objectStore("xenfts");
          if (!store.indexNames.contains("byTokenId")) {
            store.createIndex("byTokenId", "tokenId", { unique: false });
          }
        }
        if (!db.objectStoreNames.contains("scanState")) {
          db.createObjectStore("scanState", { keyPath: "address" });
        }
        if (db.objectStoreNames.contains("processProgress") && tx) {
          const progressStore = tx.objectStore("processProgress");
          if (progressStore.keyPath !== "address") {
            db.deleteObjectStore("processProgress");
            db.createObjectStore("processProgress", { keyPath: "address" });
          }
        } else if (!db.objectStoreNames.contains("processProgress")) {
          db.createObjectStore("processProgress", { keyPath: "address" });
        }
        ensureSummaryStores(db, tx);
      };
      request.onsuccess = e => resolve(e.target.result);
      request.onerror = e => reject(e.target.error);
    });
  }
  function normalizeXenftRecord(xenft) {
    if (!xenft || typeof xenft !== 'object') return xenft;
    const tokenId = xenft.tokenId ?? xenft.Xenft_id ?? xenft.ID;
    if (tokenId != null && tokenId !== '') xenft.tokenId = String(tokenId).replace(/^xenft_/, '');
    if (!xenft.Xenft_id && xenft.tokenId) xenft.Xenft_id = String(xenft.tokenId);
    return xenft;
  }
  function save(db, xenft) {
    normalizeXenftRecord(xenft);
    return new Promise((resolve, reject) => {
      const tx = db.transaction("xenfts", "readwrite");
      tx.objectStore("xenfts").put(xenft).onsuccess = () => resolve();
      tx.onerror = e => reject(e);
    });
  }
  async function getAll(db) {
    const out = [];
    let range = null;
    const batchSize = 500;

    while (true) {
      const { rows, keys } = await new Promise((resolve, reject) => {
        const tx = db.transaction("xenfts", "readonly");
        const store = tx.objectStore("xenfts");
        const rowsReq = store.getAll(range, batchSize);
        const keysReq = store.getAllKeys(range, batchSize);
        let rows = null;
        let keys = null;
        const finish = () => {
          if (rows && keys) resolve({ rows, keys });
        };
        rowsReq.onsuccess = e => {
          rows = e.target.result || [];
          finish();
        };
        keysReq.onsuccess = e => {
          keys = e.target.result || [];
          finish();
        };
        rowsReq.onerror = e => reject(e.target.error);
        keysReq.onerror = e => reject(e.target.error);
      });

      if (!rows.length) break;
      out.push(...rows.map(row => normalizeXenftRecord(row)));
      if (rows.length < batchSize || !keys.length) break;
      range = IDBKeyRange.lowerBound(keys[keys.length - 1], true);
      await (window.yieldToUi?.() || new Promise(resolve => setTimeout(resolve, 0)));
    }

    return out;
  }
  async function getByTokenId(db, tokenId) {
    const key = String(tokenId);
    return new Promise((resolve, reject) => {
      const tx = db.transaction("xenfts", "readonly");
      const store = tx.objectStore("xenfts");
      const req = store.indexNames.contains("byTokenId")
        ? store.index("byTokenId").get(key)
        : store.get(key);
      req.onsuccess = e => resolve(e.target.result || null);
      req.onerror = e => reject(e.target.error);
    });
  }
  function getTokenMap(db) {
    return new Promise((resolve, reject) => {
      const map = new Map();
      const tx = db.transaction("xenfts", "readonly");
      const req = tx.objectStore("xenfts").openCursor();
      req.onsuccess = e => {
        const cursor = e.target.result;
        if (!cursor) {
          resolve(map);
          return;
        }
        if (window.progressUI?.scanSignal?.aborted) return reject(window.progressUI.scanSignal.reason);
        const row = normalizeXenftRecord(cursor.value);
        const key = String(row?.tokenId || row?.Xenft_id || "");
        if (key) map.set(key, row);
        cursor.continue();
      };
      req.onerror = e => reject(e.target.error);
    });
  }

  // --- SCAN STATE MANAGEMENT ---
  async function getScanState(db, address) {
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction("scanState", "readonly");
        const store = tx.objectStore("scanState");
        const req = store.get(address.toLowerCase());
        req.onsuccess = e => resolve(e.target.result || null);
        req.onerror = e => reject(e.target.error);
      } catch (e) {
        resolve(null);
      }
    });
  }

  async function putScanState(db, address, lastTokenId, foundTokens) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction("scanState", "readwrite");
      tx.objectStore("scanState").put({
        address: address.toLowerCase(),
        lastScannedTokenId: Number(lastTokenId) || 0,
        foundTokens: foundTokens || 0,
        updatedAt: Date.now(),
        searchCompleted: false
      }).onsuccess = () => resolve();
      tx.onerror = e => reject(e.target.error);
    });
  }

  async function markScanComplete(db, address, totalFound) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction("scanState", "readwrite");
      tx.objectStore("scanState").put({
        address: address.toLowerCase(),
        lastScannedTokenId: 0,
        foundTokens: totalFound || 0,
        updatedAt: Date.now(),
        searchCompleted: true
      }).onsuccess = () => resolve();
      tx.onerror = e => reject(e.target.error);
    });
  }

  async function clearScanState(db, address) {
    // Use cleanHexAddr to match the format used by getScanState at line 410
    address = address.toLowerCase().replace(/^0x/i, '').padStart(40, '0');
    return new Promise((resolve, reject) => {
      const tx = db.transaction("scanState", "readwrite");
      tx.objectStore("scanState").delete(address).onsuccess = () => resolve();
      tx.onerror = e => reject(e.target.error);
    });
  }

  // Use separate Web3 instances so a retry cannot switch another request's provider.
  function createClaimReader(endpoints) {
    const chainId = Number(window.chainManager?.getCurrentConfig?.()?.id || 1);
    const contractAddress = getContractAddress();
    const clients = new Map();
    const urls = [...new Set(endpoints)];
    const ui = window.progressUI;

    async function connect(url, retry) {
      if (clients.has(url)) return clients.get(url);
      // Fail over promptly when alternatives exist. Allow slower providers
      // the original timeout on the recovery pass or with a single RPC.
      const timeout = retry || urls.length === 1 ? 12000 : 4000;
      const provider = new window.Web3.providers.HttpProvider(url, { timeout });
      const w3 = new window.Web3(provider);
      const id = await ui.withRpc(w3, () => w3.eth.getChainId());
      if (Number(id) !== chainId) throw new Error('Unexpected RPC chain');
      const client = { w3, contract: new w3.eth.Contract(window.xenftAbi, contractAddress) };
      clients.set(url, client);
      return client;
    }

    return async function readClaims(addr, fromBlock, scannedThrough) {
      const start = Math.max(0, Number(fromBlock || 0));
      const failed = new Set();
      const heads = new Map();
      async function getHead(url, retry = false) {
        if (!heads.has(url)) {
          const { w3 } = await connect(url, retry);
          const block = Number(await ui.withRpc(w3, () => w3.eth.getBlockNumber()));
          if (!Number.isSafeInteger(block) || block < start) throw new Error('RPC behind scan range');
          heads.set(url, block);
        }
        return heads.get(url);
      }

      // Fix a single inclusive upper bound for all requests for this address.
      let latest;
      for (const [index, url] of urls.entries()) {
        if (window.__wenxenScanCancelRequested) return [];
        try {
          const head = await getHead(url, index === urls.length - 1);
          if (head < scannedThrough) {
            failed.add(url);
            continue;
          }
          latest = head;
          break;
        } catch {
          clients.delete(url);
          failed.add(url);
        }
      }
      if (latest === undefined) throw new Error('No working RPC for XENFT claims');
      if (latest - start > 1000000) return [];

      // A worker owns one endpoint. Failed items stay pending for another
      // endpoint, and indexed results preserve order regardless of response time.
      async function readInOrder(items, label, read, { total, unit, optional = false }) {
        // Give the newest range to the provider that supplied the head.
        const pending = items.map((item, index) => ({ item, index }));
        const results = new Array(items.length);
        const unavailable = new Set(failed);
        const busy = new Set();
        let retried = false;
        let completed = 0;
        let retries = 0;
        function report(n = 0) {
          completed += n;
          const detail = retries ? `${unit} · ${retries} ${retries === 1 ? 'retry' : 'retries'}` : unit;
          ui.setStage('verifying', label, completed, total, detail);
        }
        report();
        async function worker() {
          while (pending.length && !window.__wenxenScanCancelRequested) {
            // Replace a failed provider immediately, even when other workers
            // are still waiting for their own responses.
            const url = urls.find(candidate => !unavailable.has(candidate) && !busy.has(candidate));
            if (!url) return;
            busy.add(url);
            const job = pending.pop();
            try {
              const head = await getHead(url, retried);
              results[job.index] = await read(clients.get(url), job.item, head, report);
            } catch {
              unavailable.add(url);
              heads.delete(url);
              clients.delete(url);
              pending.push(job);
              retries++;
              report();
            } finally {
              busy.delete(url);
            }
          }
        }
        while (pending.length) {
          if (window.__wenxenScanCancelRequested) return [];
          const available = urls.filter(url => !unavailable.has(url));
          if (!available.length) {
            if (!retried) {
              retried = true;
              unavailable.clear();
              continue;
            }
            if (optional) return results;
            throw new Error('RPCs exhausted during ' + label);
          }
          await Promise.all(available.slice(0, Math.min(4, pending.length)).map(worker));
        }
        return results;
      }

      async function readRange(client, range, head, report) {
        const { contract } = client;
        if (head < range.end) throw new Error('RPC behind requested block');
        let size = range.end - range.start + 1;
        for (let block = range.start; block <= range.end;) {
          if (window.__wenxenScanCancelRequested) throw new Error('Scan stopped');
          const end = Math.min(block + size - 1, range.end);
          try {
            const logs = await ui.withRpc(contract, () => contract.getPastEvents('EndTorrent', {
              filter: { user: addr }, fromBlock: block, toBlock: end
            }));
            if (!Array.isArray(logs)) throw new Error('Invalid log response');
            // Keep completed subranges if the next request needs another RPC.
            range.events.push(...logs);
            range.start = end + 1;
            report(end - block + 1);
            block = end + 1;
          } catch (error) {
            if (size <= 100 || !/413|range|too many results|response size/i.test(error.message)) throw error;
            size = Math.max(100, Math.floor(size / 10));
          }
        }
        return range.events;
      }

      const ranges = [];
      const span = latest - start + 1;
      const workers = Math.min(4, urls.length, Math.ceil(span / 25000));
      const size = Math.min(50000, Math.ceil(span / workers));
      for (let block = start; block <= latest; block += size) {
        ranges.push({ start: block, end: Math.min(block + size - 1, latest), events: [] });
      }
      const batches = await readInOrder(ranges, 'Checking XENFT claim events', readRange, {
        total: span, unit: 'blocks checked'
      });
      const events = batches.flat();
      if (!events.length || window.__wenxenScanCancelRequested) return [];

      // Multiple claims in a block share one timestamp lookup.
      const blocks = [...new Set(events.map(event => event.blockHash || event.blockNumber))];
      const timestamps = await readInOrder(blocks, 'Reading claim timestamps', async ({ w3 }, block, head, report) => {
        const result = await ui.withRpc(w3, () => w3.eth.getBlock(block));
        if (!result) throw new Error('Missing claim block');
        report(1);
        return Number(result.timestamp) || 0;
      }, { total: blocks.length, unit: 'timestamps read', optional: true });
      const byBlock = new Map(blocks.map((block, index) => [block, timestamps[index]]));
      return events.map(event => ({
        type: 'bulkClaimMintReward',
        tokenId: String(event.returnValues?.tokenId ?? ''),
        to: String(event.returnValues?.to ?? ''),
        hash: event.transactionHash || '',
        timeStamp: byBlock.get(event.blockHash || event.blockNumber) || 0,
        blockNumber: event.blockNumber
      }));
    };
  }

  // xenft_scanner.js — persistent RPC warning popup
  function ensureToastEl() {
    let el = document.getElementById("globalToast");
    if (el) return el;

    el = document.createElement("div");
    el.id = "globalToast";
    el.className = "toast";

    // Close button
    const btn = document.createElement("button");
    btn.textContent = "×";
    btn.style.float = "right";
    btn.style.fontSize = "20px";
    btn.style.background = "transparent";
    btn.style.border = "none";
    btn.style.cursor = "pointer";
    btn.onclick = () => el.remove();

    el.appendChild(btn);

    const msgSpan = document.createElement("span");
    msgSpan.id = "globalToastMessage";
    el.appendChild(msgSpan);

    document.body.appendChild(el);
    return el;
  }

  function showPersistentToast(msg, kind = "error") {
    const el = ensureToastEl();
    const msgSpan = el.querySelector("#globalToastMessage");
    if (msgSpan) msgSpan.textContent = msg;
    el.classList.remove("success", "error");
    if (kind) el.classList.add(kind);
    el.classList.add("show");   // stays until user clicks ×
  }

  let __rpcWarnedOnce = false;
  function warnRpcIncompatible(rpc, detail) {
    if (__rpcWarnedOnce) return;
    __rpcWarnedOnce = true;

    const txt = `This RPC seems incompatible with XENFT scanning:\n${rpc}\n\n` +
      `It timed out / doesn't support required calls.\n` +
      `Open Settings → “Custom ETH RPCs” and remove it, or move a different RPC to the top.\n\n` +
      `Details: ${detail || "timeout"}`;

    try { showPersistentToast(txt, "error"); }
    catch { alert(txt); }
  }

  // --- RPC helper ---
  // xenft_scanner.js — getWorkingContract
  async function getWorkingContract(rpcList) {
    // Get chain-specific XENFT contract address dynamically
    const xenftAddress = getContractAddress();
    
    for (let i = 0; i < rpcList.length; i++) {
      const rpc = rpcList[i].trim();
      if (!rpc) continue;
      try {
        const w3 = new Web3(rpc);
        await window.progressUI.withRpc(w3, () => w3.eth.getChainId());
        // NEW: remember which RPC we're using for XENFT scanning
        window._activeXenftRpc = rpc;
        return new w3.eth.Contract(window.xenftAbi, xenftAddress);
      } catch {}
    }
    throw new Error("No working RPC endpoints found");
  }

  // --- Helper functions for scan state and progress tracking ---
  function cleanHexAddr(addr) {
    if (!addr || typeof addr !== 'string') return '';
    return addr.toLowerCase().replace(/^0x/i, '').padStart(40, '0');
  }

  function getScanState(db, address) {
    address = cleanHexAddr(address);
    return new Promise((resolve, reject) => {
      const tx = db.transaction('scanState', 'readonly');
      tx.objectStore('scanState').get(address).onsuccess = e => resolve(e.target.result || null);
      tx.onerror = e => reject(e.target.error);
    });
  }

  function saveScanState(db, address, lastScannedBlock, lastTransactionBlock, forceRescan = false) {
    address = cleanHexAddr(address);
    return new Promise((resolve, reject) => {
      const tx = db.transaction('scanState', 'readwrite');
      const store = tx.objectStore('scanState');

      // On force rescan, don't preserve old lastTransactionBlock
      if (forceRescan) {
        const newState = {
          address,
          lastScannedBlock: Number(lastScannedBlock) || 0,
          lastTransactionBlock: Number(lastTransactionBlock) || 0,
          lastScannedAt: Date.now()
        };
        store.put(newState).onsuccess = () => resolve();
        tx.onerror = e => reject(e.target.error);
      } else {
        // Get existing state to preserve lastTransactionBlock if not provided
        const getRequest = store.get(address);
        getRequest.onsuccess = () => {
          const existing = getRequest.result || {};
          const newState = {
            address,
            lastScannedBlock: Number(lastScannedBlock) || 0,
            lastTransactionBlock: lastTransactionBlock > 0 ? lastTransactionBlock : (existing.lastTransactionBlock || 0),
            lastScannedAt: Date.now()
          };
          store.put(newState).onsuccess = () => resolve();
        };
        getRequest.onerror = e => reject(e.target.error);
        tx.onerror = e => reject(e.target.error);
      }
    });
  }

  function getProcessProgress(db, address) {
    address = cleanHexAddr(address);
    return new Promise((resolve, reject) => {
      const tx = db.transaction('processProgress', 'readonly');
      tx.objectStore('processProgress').get(address).onsuccess = e => resolve(e.target.result || null);
      tx.onerror = e => reject(e.target.error);
    });
  }

  function saveProcessProgress(db, address, lastProcessedTxIndex, lastProcessedTxHash, totalProcessed) {
    address = cleanHexAddr(address);
    return new Promise((resolve, reject) => {
      const tx = db.transaction('processProgress', 'readwrite');
      const progress = totalProcessed === undefined
        ? {
          address,
          lastProcessedTokenId: String(lastProcessedTxIndex || ""),
          totalProcessed: Number(lastProcessedTxHash) || 0,
          updatedAt: Date.now()
        }
        : {
          address,
          lastProcessedTxIndex: Number(lastProcessedTxIndex) || 0,
          lastProcessedTxHash: String(lastProcessedTxHash || ""),
          totalProcessed: Number(totalProcessed) || 0,
          updatedAt: Date.now()
        };
      tx.objectStore('processProgress').put(progress).onsuccess = () => resolve();
      tx.onerror = e => reject(e.target.error);
    });
  }

  function clearProcessProgress(db, address) {
    address = cleanHexAddr(address);
    return new Promise((resolve, reject) => {
      const tx = db.transaction('processProgress', 'readwrite');
      tx.objectStore('processProgress').delete(address).onsuccess = () => resolve();
      tx.onerror = e => reject(e.target.error);
    });
  }

  // --- Chunked XENFT transfer fetching with incremental scanning ---
  async function fetchXenftTransfersInRange(userAddress, apiKey, startBlock, endBlock) {
    const contractAddr = getContractAddress();
    const chainId = window.chainManager?.getCurrentConfig()?.id || 1;

    if (window.explorerApiClient?.fetchTokenNftTxs) {
      return window.progressUI.waitForScan(() => window.explorerApiClient.fetchTokenNftTxs({
        signal: window.progressUI.scanSignal,
        address: userAddress,
        contractAddress: contractAddr,
        startBlock,
        endBlock,
        apiKey
      }));
    }

    // Use Etherscan V2 multichain API for all chains
    const url = `https://api.etherscan.io/v2/api?chainid=${chainId}&module=account&action=tokennfttx&contractaddress=${contractAddr}&address=${userAddress}&startblock=${startBlock}&endblock=${endBlock}&page=1&offset=10000&sort=asc&apikey=${apiKey}`;

    const MAX_ATTEMPTS = 3;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 30000);

        const res = await fetch(url, {
          signal: controller.signal
        });

        clearTimeout(timeoutId);
        if (!res.ok) {
          throw new Error(`Etherscan API returned status ${res.status}`);
        }

        const data = await res.json();

        // Handle common API responses
        if (data.status === "0") {
          if (data.message === "No transactions found") {
            return []; // Valid empty result
          }
          if (data.message.toLowerCase().includes('rate limit')) {
            throw new Error('RATE_LIMIT');
          }
          throw new Error(`API Error: ${data.message}`);
        }

        if (data.status === "1" && Array.isArray(data.result)) {
          return data.result;
        }

        throw new Error(`Unexpected API response: ${JSON.stringify(data)}`);

      } catch (error) {
        if (attempt === MAX_ATTEMPTS) {
          throw error; // Last attempt, re-throw
        }

        // Handle rate limits with exponential backoff
        if (error.message.includes('RATE_LIMIT') || error.message.includes('rate limit')) {
          const backoffTime = Math.min(5000, 1000 * Math.pow(2, attempt));
          await new Promise(resolve => setTimeout(resolve, backoffTime));
        } else {
          // Regular backoff for other errors
          await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
        }
      }
    }
  }

  // --- Improved XENFT scanning using chunked incremental approach ---
  async function scanEventBased(addr, etherscanApiKey, existingByTokenId, forceRescan = false) {
    const currentChain = window.chainManager?.getCurrentChain?.() || 'ETHEREUM';
    // Starting chunked incremental scan

    const db = await openDB();
    const CHUNK_SIZE = 50000; // Process 50k blocks at a time
    const SAFETY_BUFFER_BLOCKS = 10000; // Safety buffer for incremental scanning (~1 day on Ethereum)

    try {
      // Clear progress on force rescan
      if (forceRescan) {
        await clearScanState(db, addr);
        await clearProcessProgress(db, addr);
        debugLog(`[XENFT] Force rescan - cleared all scan state for ${addr}`);
      }

      // Get scan state for incremental scanning
      const scanState = await getScanState(db, addr);
      const lastTransactionBlock = scanState?.lastTransactionBlock || 0;
      debugLog(`[XENFT] Scan state for ${addr}:`, scanState, 'lastTransactionBlock:', lastTransactionBlock);

      // Get chain-specific deployment block
      const deploymentBlock = window.chainManager?.getDeploymentBlock?.('XENFT_TORRENT') || window.chainManager?.getXenDeploymentBlock?.() || 15704871;
      debugLog(`[XENFT] Deployment block for ${currentChain}:`, deploymentBlock);

      // Use safety buffer approach: always rescan last 10k blocks (~1 day)
      const safeStartBlock = lastTransactionBlock > 0
        ? Math.max(lastTransactionBlock - SAFETY_BUFFER_BLOCKS, deploymentBlock)
        : deploymentBlock;
      debugLog(`[XENFT] Safe start block calculated:`, safeStartBlock, `(lastTxBlock: ${lastTransactionBlock}, buffer: ${SAFETY_BUFFER_BLOCKS} blocks)`);

      // Get current block using Web3 directly
      const rpcEndpoints = window.chainManager?.getRPCEndpoints() || [getDefaultRpc()];
      let currentBlock;
      const ui = window.progressUI;
      ui?.setStage('fetching', 'Reading latest block');

      // Try to get current block from any working RPC
      for (const rpc of rpcEndpoints) {
        try {
          const w3 = new Web3(rpc);
          currentBlock = await window.progressUI.withRpc(w3, () => w3.eth.getBlockNumber());
          break;
        } catch (e) {
          console.warn(`[XENFT] Failed to get block number from ${rpc}:`, e.message);
          continue;
        }
      }

      if (!currentBlock) {
        throw new Error('Failed to get current block number from any RPC endpoint');
      }

      if (safeStartBlock > currentBlock) {
        ui?.setSource();
        ui?.setStage('complete', 'No new blocks to scan');
        return [];
      }

      // Get process progress for crash recovery
      const processProgress = forceRescan ? null : await getProcessProgress(db, addr);
      let allTransfers = [];
      let totalProcessed = processProgress?.totalProcessed || 0;
      let lastProcessedTxHash = processProgress?.lastProcessedTxHash || "";

      // Process in chunks
      const totalChunks = Math.ceil((currentBlock - safeStartBlock + 1) / CHUNK_SIZE);
      let chunkIndex = 0;

      ui?.setSource('Explorer', 'Etherscan');

      for (let blockStart = safeStartBlock; blockStart <= currentBlock; blockStart += CHUNK_SIZE) {
        const blockEnd = Math.min(blockStart + CHUNK_SIZE - 1, currentBlock);
        chunkIndex++;

        const detail = `Blocks ${blockStart}–${blockEnd} · ${allTransfers.length.toLocaleString()} transfers found`;
        ui?.setStage('fetching', 'Fetching transfer history', chunkIndex - 1, totalChunks, detail);

        debugLog(`[XENFT] Fetching chunk ${chunkIndex}/${totalChunks}: blocks ${blockStart}-${blockEnd}`);
        try {
          const chunkTransfers = await fetchXenftTransfersInRange(addr, etherscanApiKey, blockStart, blockEnd);
          debugLog(`[XENFT] Chunk ${chunkIndex}/${totalChunks} returned ${chunkTransfers ? chunkTransfers.length : 0} transfers`);

          if (chunkTransfers && chunkTransfers.length > 0) {
            allTransfers.push(...chunkTransfers);

            // Save progress after each chunk
            const lastTx = chunkTransfers[chunkTransfers.length - 1];
            await saveProcessProgress(db, addr, chunkIndex, lastTx.hash, totalProcessed + chunkTransfers.length);
          }
          ui?.setStage('fetching', 'Fetching transfer history', chunkIndex, totalChunks,
            `${allTransfers.length.toLocaleString()} transfers found`);

          // Update scan state with the highest block processed
          await saveScanState(db, addr, blockEnd, Math.max(lastTransactionBlock, blockEnd), forceRescan);

          // Rate limiting between chunks
          if (blockEnd < currentBlock) {
            await new Promise(resolve => setTimeout(resolve, 200));
          }

        } catch (error) {
          ui?.scanSignal?.throwIfAborted();
          // Continue with next chunk on non-fatal errors
          if (!error.message.includes('timeout') && !error.message.includes('network')) {
            continue;
          }
          throw error; // Re-throw fatal errors
        }
      }

      // Process transfers to find currently owned tokens
      const ownedTokens = new Set();

      ui?.setSource();
      ui?.setStage('processing', 'Determining XENFT ownership', null, null,
        `${allTransfers.length.toLocaleString()} transfers`);

      // Process transfers chronologically to track ownership
      for (const transfer of allTransfers) {
        const tokenId = transfer.tokenID;
        const fromAddr = transfer.from.toLowerCase();
        const toAddr = transfer.to.toLowerCase();
        const userAddr = addr.toLowerCase();

        if (toAddr === userAddr) {
          // Token transferred TO user (mint or receive)
          ownedTokens.add(tokenId);
        } else if (fromAddr === userAddr) {
          // Token transferred FROM user (sent away)
          ownedTokens.delete(tokenId);
        }
      }

      let tokenIds = Array.from(ownedTokens);

      // IMPORTANT: If incremental scan found no new transfers, we still need to check
      // existing tokens in the database for status updates (like claims)
      if (tokenIds.length === 0 && !forceRescan) {
        debugLog(`[XENFT] No new transfers found - checking database for tokens needing refresh`);
        const existingTokens = Array.from(existingByTokenId.values());
        const now = Math.floor(Date.now() / 1000);
        const REFRESH_WINDOW_DAYS = 7;
        const REFRESH_WINDOW_SECONDS = REFRESH_WINDOW_DAYS * 24 * 60 * 60;

        // Only refresh tokens that are:
        // 1. Owned by this user
        // 2. Within 7 days of maturity OR past maturity (not already redeemed)
        const tokensNeedingRefresh = existingTokens
          .filter(t => {
            if ((t.owner || '').toLowerCase() !== addr.toLowerCase()) return false;

            const maturityTs = Number(t.Maturity_Timestamp || t.maturityTs || 0);
            const isRedeemed = Number(t.redeemed || 0) === 1;

            // Skip if already redeemed
            if (isRedeemed) return false;

            // Include if within 7 days of maturity or past maturity
            const timeUntilMaturity = maturityTs - now;
            return timeUntilMaturity <= REFRESH_WINDOW_SECONDS;
          })
          .map(t => t.tokenId || t.Xenft_id);

        if (tokensNeedingRefresh.length > 0) {
          debugLog(`[XENFT] Found ${tokensNeedingRefresh.length} tokens needing refresh (within 7 days of maturity or past maturity)`);
          tokenIds = tokensNeedingRefresh;
        } else {
          debugLog(`[XENFT] No tokens need refreshing - all are either far future or already claimed`);
        }
      }

      // Clear process progress on successful completion
      await clearProcessProgress(db, addr);

      return tokenIds.sort((a, b) => Number(a) - Number(b));

    } catch (error) {
      window.progressUI.scanSignal?.throwIfAborted();
      console.error('[XENFT] scanEventBased failed with error:', error);
      console.error('[XENFT] Error details:', {
        message: error.message,
        stack: error.stack,
        address: addr,
        chain: currentChain
      });
      return null; // Signal fallback needed
    }
  }

  // --- public scan() ---
  async function scan({ forceRescan = !!document.getElementById('forceRescan')?.checked } = {}) {
    // Uses same inputs UI as Cointool settings
    const addressEl = document.getElementById("ethAddress");
    const rpcEl = document.getElementById("customRPC");
    const addressInput = (window.normalizeMultiLineValue ? window.normalizeMultiLineValue(addressEl?.value || "", 'address') : (addressEl?.value || "")).trim();
    if (addressEl) addressEl.value = addressInput;
    if (!addressInput) { alert("Enter at least one wallet address in Settings."); return; }

    const rpcInput = (window.normalizeMultiLineValue ? window.normalizeMultiLineValue(rpcEl?.value || getDefaultRpc(), 'rpc') : (rpcEl?.value || getDefaultRpc())).trim();
    if (rpcEl) rpcEl.value = rpcInput;
    const rpcEndpoints = window.splitMultiLineValue ? window.splitMultiLineValue(rpcInput, 'rpc') : rpcInput.split(/\s+|\n+/).map(s=>s.trim()).filter(Boolean);
    if (rpcEndpoints.length === 0) { alert("Enter at least one RPC endpoint."); return; }

    const addresses = window.splitMultiLineValue ? window.splitMultiLineValue(addressInput, 'address') : addressInput.split(/\s+|\n+/).map(s=>s.trim()).filter(Boolean);

    const ui = window.progressUI;
    ui?.show(true);
    ui?.setType('XENFTs');
    ui?.setStage('preparing', 'Connecting to XENFT RPC');
    let contract;
    try { contract = await getWorkingContract(rpcEndpoints); }
    catch {
      if (!window.__scanUnifiedActive) ui?.show(false);
      if (window.__wenxenScanCancelRequested) return;
      alert("Could not connect to any RPC.");
      return;
    }

    const db = await openDB();
    const readClaims = createClaimReader(rpcEndpoints);
    const existingByTokenId = await getTokenMap(db);
    let incompleteClaims = 0;

    for (let i = 0; i < addresses.length; i++) {
      if (window.__wenxenScanCancelRequested) return;
      const addr = addresses[i];
      ui?.setAddress(i + 1, addresses.length, addr);
      let tokenIds = [];
      // xenft_scanner.js — inside scan(), where tokenIds are fetched per address
      try {
        // Debug logging
        const currentChain = window.chainManager?.getCurrentChain?.() || 'ETHEREUM';
        const contractAddress = contract.options.address;
        console.log(`XENFT Scanner - Chain: ${currentChain}, Contract: ${contractAddress}, Address: ${addr}`);
        
        // Use unified fast event-based scanning for all chains
        const etherscanApiKey = document.getElementById('etherscanApiKey')?.value?.trim();
        if (!etherscanApiKey) {
          console.error(`XENFT Scanner - Etherscan API key required for ${currentChain} scanning`);
          alert(`Please add an Etherscan Multichain API key in Settings to scan ${currentChain} XENFTs`);
          continue;
        }

        // Use fast event-based scanning for all chains
        try {
          console.log('XENFT Scanner - Calling unified event-based scanner...');
          const eventTokenIds = await scanEventBased(addr, etherscanApiKey, existingByTokenId, forceRescan);
          if (eventTokenIds !== null) {
            tokenIds = eventTokenIds;
            console.log(`XENFT Scanner - Event-based scan found ${tokenIds.length} tokens for ${addr} on ${currentChain}`);
          } else {
            console.log('XENFT Scanner - Event-based scan returned null, skipping address');
            continue;
          }
        } catch (eventScanError) {
          if (window.__wenxenScanCancelRequested) return;
          console.error('XENFT Scanner - Event-based scan threw error:', eventScanError);
          continue;
        }

        // Event-based scanning is now complete for all chains, proceed to token processing
      } catch (e) {
        const msg = (e && (e.message || String(e))) || "";
        // Detect HTTP 408 or EVM timeout shapes
        if (/408|request timeout|evm timeout|timeout/i.test(msg)) {
          const rpc = window._activeXenftRpc || (Array.isArray(rpcEndpoints) ? rpcEndpoints[0] : "");
          warnRpcIncompatible(rpc, msg);
        }
        console.warn("Token fetch failed for", addr, e);
        continue;
      }

      // Get process progress for crash recovery
      let processProgress = null;
      if (!forceRescan) {
        processProgress = await getProcessProgress(db, addr);
      } else {
        await clearProcessProgress(db, addr);
        debugLog(`[XENFT] Force rescan enabled - cleared process progress for ${addr}`);
      }

      let startFromIndex = 0;
      if (processProgress && processProgress.lastProcessedTokenId) {
        const resumeIndex = tokenIds.findIndex(id => String(id) === String(processProgress.lastProcessedTokenId));
        if (resumeIndex !== -1) {
          startFromIndex = resumeIndex + 1; // Start after the last processed token
          debugLog(`[XENFT] Resuming from token ${startFromIndex}/${tokenIds.length} (ID: ${processProgress.lastProcessedTokenId})`);
        }
      }

      const tokensToProcess = tokenIds.slice(startFromIndex);
      let processed = startFromIndex;
      let _startedAt = Date.now();
      let _lastUi = 0;
      for (const tokenId of tokensToProcess) {
        if (window.__wenxenScanCancelRequested) return;
        try {
          const tokenKey = String(tokenId);
          const existing = existingByTokenId.get(tokenKey) || await getByTokenId(db, tokenKey);

          // DEBUG: Track specific token
          if (XENFT_DEBUG && (tokenId == 64010 || tokenId == 64091)) {
            console.log(`[XENFT DEBUG] ========== Processing Token ${tokenId} ==========`);
            console.log(`[XENFT DEBUG] Token ${tokenId} - Existing in DB:`, existing ? 'YES' : 'NO');
            if (existing) {
              console.log(`[XENFT DEBUG] Token ${tokenId} - DB Data:`, {
                Xenft_id: existing.Xenft_id,
                tokenId: existing.tokenId,
                redeemed: existing.redeemed,
                Maturity_Timestamp: existing.Maturity_Timestamp,
                maturityTs: existing.maturityTs,
                Status: existing.Status,
                actions: existing.actions
              });
            }
          }

          const now = Math.floor(Date.now() / 1000);
          let maturityTs = 0;
          if (existing) {
            if ('Maturity_Timestamp' in existing) {
              maturityTs = Number(existing.Maturity_Timestamp || 0);
            } else if ('maturityTs' in existing) {
              maturityTs = Number(existing.maturityTs || 0);
            }
          }

          const isRedeemed = existing ? Number(existing.redeemed || 0) === 1 : false;
          const isFutureMaturing = existing ? (maturityTs > now) : false;

          // DEBUG: Track specific token
          if (XENFT_DEBUG && (tokenId == 64010 || tokenId == 64091)) {
            console.log(`[XENFT DEBUG] Token ${tokenId} - Current timestamp:`, now);
            console.log(`[XENFT DEBUG] Token ${tokenId} - Maturity timestamp:`, maturityTs);
            console.log(`[XENFT DEBUG] Token ${tokenId} - Is redeemed (from DB):`, isRedeemed);
            console.log(`[XENFT DEBUG] Token ${tokenId} - Is future maturing:`, isFutureMaturing);
          }

          // Skip tokens that are far in the future (more than 7 days away)
          const REFRESH_WINDOW_DAYS = 7;
          if (existing && isFutureMaturing) {
            const daysUntilMaturity = (maturityTs - now) / (24 * 60 * 60);
            if (daysUntilMaturity > REFRESH_WINDOW_DAYS) {
              // DEBUG: Track specific token
              if (XENFT_DEBUG && (tokenId == 64010 || tokenId == 64091)) {
                console.log(`[XENFT DEBUG] Token ${tokenId} - SKIPPING: Future maturing (${daysUntilMaturity.toFixed(2)} days away)`);
              }
              // Skip tokens maturing more than 7 days in the future
              continue;
            } else {
              // DEBUG: Track specific token
              if (XENFT_DEBUG && (tokenId == 64010 || tokenId == 64091)) {
                console.log(`[XENFT DEBUG] Token ${tokenId} - Within 7 day window (${daysUntilMaturity.toFixed(2)} days), will refresh`);
              }
            }
          }

          // Always refresh tokens that:
          // 1. Don't exist in DB yet
          // 2. Have recently matured (within 7 days of maturity)
          // 3. Are past maturity (might have been claimed)
          // This ensures we catch status changes like claiming

          // DEBUG: Track specific token
          if (XENFT_DEBUG && (tokenId == 64010 || tokenId == 64091)) {
            console.log(`[XENFT DEBUG] Token ${tokenId} - Proceeding to fetch blockchain data...`);
          }

          let detail = null;
          
          // Get the correct contract address for the current chain
          const currentChain = window.chainManager?.getCurrentChain?.() || 'ETHEREUM';
          const xenftContractAddress = getContractAddress();
          console.log(`XENFT Scanner - Processing token ${tokenId} with contract ${xenftContractAddress}`);
          
          for (const rpc of rpcEndpoints) {
            try {
              const w3 = new Web3(rpc);
              const c  = new w3.eth.Contract(window.xenftAbi, xenftContractAddress);
              ui?.setStage('processing', 'Reading XENFT details', processed, tokenIds.length, `Token #${tokenId}`);
              
              // First check if token exists by checking vmuCount (like Python code)
              let vmuCount = 0;
              try {
                console.log(`XENFT Scanner - Checking vmuCount for token ${tokenId} on ${rpc}`);
                vmuCount = await window.progressUI.withRpc(c, () => c.methods.vmuCount(tokenId).call());
                console.log(`XENFT Scanner - Token ${tokenId} has vmuCount: ${vmuCount}`);
              } catch (e) {
                console.log(`Token ${tokenId} vmuCount check failed: ${e.message}`);
                continue; // A failed call does not establish that the token is missing.
              }
              
              // Only process if vmuCount > 0 (token exists)
              if (Number(vmuCount) === 0) {
                console.log(`Token ${tokenId} has vmuCount of 0, skipping`);
                break;
              }
              
              // Drain both reads on this provider before trying another one.
              const [uriResult, infoResult] = await Promise.allSettled([
                ui.withRpc(c, () => c.methods.tokenURI(tokenId).call()),
                ui.withRpc(c, () => c.methods.mintInfo(tokenId).call())
              ]);
              if (uriResult.status === 'rejected' || infoResult.status === 'rejected') continue;
              const tokenUri = uriResult.value;
              const tokenData = extractTokenData(tokenUri);
              const xenftId = tokenData.name ? tokenData.name.split('#').pop().trim() : tokenId;
              
              // Use tokenId directly for mintInfo, like in Python code
              const mintInfo = decodeMintInfo(infoResult.value);

              // DEBUG: Track specific token
              if (XENFT_DEBUG && (tokenId == 64010 || tokenId == 64091)) {
                console.log(`[XENFT DEBUG] Token ${tokenId} - Blockchain mintInfo:`, mintInfo);
                console.log(`[XENFT DEBUG] Token ${tokenId} - Blockchain redeemed value:`, mintInfo.redeemed);
              }

              const maturityDate = new Date(mintInfo.maturityTs * 1000);
              const localMaturity = (typeof luxon !== "undefined"
                ? luxon.DateTime.fromJSDate(maturityDate).toFormat('yyyy LLL dd, hh:mm a') // two-digit hour
                : formatLocalDate(maturityDate));
              const utcMaturity   = formatUTCDate(maturityDate);
              const maturityKey = (typeof luxon !== "undefined")
                ? luxon.DateTime.fromSeconds(mintInfo.maturityTs)
                  .setZone(Intl.DateTimeFormat().resolvedOptions().timeZone)
                  .toFormat("yyyy-LL-dd")
                : (function(d){ return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0"); })(new Date(mintInfo.maturityTs*1000));


              // Get xenBurned value like Python code
              let xenBurned = 0;
              try {
                xenBurned = await window.progressUI.withRpc(c, () => c.methods.xenBurned(tokenId).call());
              } catch (e) {
                console.log(`Failed to get xenBurned for token ${tokenId}`);
              }
              const checkedAt = Date.now();
              
              detail = {
                owner: addr,
                tokenId: tokenId,
                Xenft_id: xenftId,
                AMP: tokenData.attributes ? (tokenData.attributes.find(a => a.trait_type === "AMP")?.value || "") : "",
                Category: tokenData.attributes ? (tokenData.attributes.find(a => a.trait_type === "Category")?.value || "") : "",
                Class: tokenData.attributes ? (tokenData.attributes.find(a => a.trait_type === "Class")?.value || "") : "",
                "EAA (%)": tokenData.attributes ? (tokenData.attributes.find(a => a.trait_type === "EAA (%)")?.value || "") : "",
                "Maturity_Date_Fmt": localMaturity,
                "Maturity UTC": utcMaturity,
                Term: tokenData.attributes ? (tokenData.attributes.find(a => a.trait_type === "Term")?.value || "") : "",
                VMUs: vmuCount.toString(), // Use the actual vmuCount we fetched
                "XEN Burned": xenBurned.toString(),
                redeemed: mintInfo.redeemed,
                lastCheckedAt: checkedAt,
                scanUpdatedAt: checkedAt,
                maturityDateOnly: maturityKey,
                Maturity_Timestamp: Number(mintInfo.maturityTs),
                amp: mintInfo.amp,
                apex: mintInfo.apex,
                cRank: tokenData.attributes ? (tokenData.attributes.find(a => a.trait_type === "cRank")?.value || "") : "",
                collector: mintInfo.collector,
                eaa: mintInfo.eaa,
                limited: mintInfo.limited,
                maturityTs: mintInfo.maturityTs,
                nftClass: mintInfo.nftClass,
                rank: mintInfo.rank,
                term: mintInfo.term,
                owner: addr
              };
              // Attach important flags/fields
              try { detail.owner = addr; } catch(_){}
              try { detail.redeemed = Number(mintInfo.redeemed)||0; } catch(_){}
              // default actions container
              if (!Array.isArray(detail.actions)) detail.actions = [];

              // DEBUG: Track specific token before saving
              if (XENFT_DEBUG && (tokenId == 64010 || tokenId == 64091)) {
                console.log(`[XENFT DEBUG] Token ${tokenId} - Saving to DB with detail:`, {
                  Xenft_id: detail.Xenft_id,
                  tokenId: detail.tokenId,
                  redeemed: detail.redeemed,
                  owner: detail.owner,
                  actions: detail.actions
                });
              }

              if (window.__wenxenScanCancelRequested) return;
              await save(db, detail);
              existingByTokenId.set(String(detail.tokenId || detail.Xenft_id), detail);

              // DEBUG: Track specific token after saving
              if (XENFT_DEBUG && (tokenId == 64010 || tokenId == 64091)) {
                const savedRecord = await getByTokenId(db, tokenId);
                console.log(`[XENFT DEBUG] Token ${tokenId} - Verified DB record after save:`, {
                  Xenft_id: savedRecord?.Xenft_id,
                  tokenId: savedRecord?.tokenId,
                  redeemed: savedRecord?.redeemed,
                  actions: savedRecord?.actions
                });
              }

              // Save progress after each token for crash recovery
              await saveProcessProgress(db, addr, tokenId, processed + 1);
              break;
            } catch {}
          }
          if (!detail) { console.warn("Could not fetch detail for token", tokenId); continue; }
        } catch (e) {
          console.warn("Failed token", tokenId, e);
        } finally {
          processed++;
          const now = Date.now();
          if (now - _lastUi > 300 || processed === tokenIds.length) {
            ui?.setStage('processing', 'Reading XENFT details', processed, tokenIds.length, `Token #${tokenId}`);
            const elapsed = (now - _startedAt) / 1000;
            const rate = processed / Math.max(1, elapsed);
            const remain = Math.max(0, tokenIds.length - processed);
            const eta = rate > 0 ? remain / rate : 0;
            ui?.setEta(eta);
            _lastUi = now;
          }
        }
      }

      // After processing all tokens for this address, scan for EndTorrent (claim) events
      try {
        debugLog(`[XENFT DEBUG] ========== Starting EndTorrent Event Scan for ${addr} ==========`);
        ui?.setSource();
        ui?.setStage('verifying', 'Checking XENFT claim events');

        // Use the same scan state to determine where to start scanning for events
        const scanState = await getScanState(db, addr);
        const lastTransactionBlock = scanState?.lastTransactionBlock || 0;

        // Scan from deployment block or last transaction block (whichever is later)
        const deploymentBlock = window.chainManager?.getDeploymentBlock?.('XENFT_TORRENT') || window.chainManager?.getXenDeploymentBlock?.() || 15704871;
        let startBlock = lastTransactionBlock > 0
          ? Math.max(lastTransactionBlock - 100000, deploymentBlock)  // Look back 100k blocks max
          : deploymentBlock;

        debugLog(`[XENFT DEBUG] EndTorrent scan - Starting from block:`, startBlock, `(deployment: ${deploymentBlock}, lastTx: ${lastTransactionBlock})`);

        const actions = await readClaims(addr, startBlock, scanState?.lastScannedBlock || 0);
        if (window.__wenxenScanCancelRequested) return;
        debugLog(`[XENFT] Found ${actions.length} EndTorrent (claim) events for ${addr}`);

        // DEBUG: Log all claim events
        if (actions.length > 0) {
          debugLog(`[XENFT DEBUG] All claim events:`, actions);
        }

        if (actions.length) {
          const byToken = actions.reduce((acc, a) => {
            (acc[String(a.tokenId)] ||= []).push(a);
            return acc;
          }, {});

          // DEBUG: Show which tokens have claim events
          debugLog(`[XENFT DEBUG] Tokens with claim events:`, Object.keys(byToken));

          for (const tid of Object.keys(byToken)) {
            if (window.__wenxenScanCancelRequested) return;
            const row = existingByTokenId.get(tid);
            if (!row) continue;
            if ((row.owner || "").toLowerCase() !== addr.toLowerCase()) continue;
            const acts = byToken[tid] || [];

            // DEBUG: Track specific tokens
            if (XENFT_DEBUG && (tid == '64010' || tid == '64091')) {
              console.log(`[XENFT DEBUG] Token ${tid} - Found in DB for event processing`);
              console.log(`[XENFT DEBUG] Token ${tid} - Has claim events:`, acts.length > 0);
              console.log(`[XENFT DEBUG] Token ${tid} - Events:`, acts);
              console.log(`[XENFT DEBUG] Token ${tid} - Current redeemed value:`, row.redeemed);
            }

            if (acts.length) {
              const previous = row.actions || [];
              const known = new Set(previous.filter(a => a.type === 'bulkClaimMintReward').map(a => a.hash));
              row.actions = previous.concat(acts.filter(a => !a.hash || !known.has(a.hash)));
              row.latestActionTimestamp = Math.max(
                ...row.actions.map(x => Number(x.timeStamp || 0))
              );
              row.lastCheckedAt = Date.now();
              row.scanUpdatedAt = row.lastCheckedAt;
              // If there's a claim action, mark as redeemed
              if (acts.some(a => a.type === "bulkClaimMintReward")) {
                row.redeemed = 1;
                debugLog(`[XENFT] Marking token ${tid} as claimed (redeemed=1)`);

                // DEBUG: Track specific tokens
                if (XENFT_DEBUG && (tid == '64010' || tid == '64091')) {
                  console.log(`[XENFT DEBUG] Token ${tid} - SETTING REDEEMED = 1`);
                  console.log(`[XENFT DEBUG] Token ${tid} - About to save row:`, {
                    Xenft_id: row.Xenft_id,
                    tokenId: row.tokenId,
                    redeemed: row.redeemed,
                    actions: row.actions
                  });
                }
              }
              await save(db, row);
              existingByTokenId.set(String(row.tokenId || row.Xenft_id), row);

              // DEBUG: Verify save for specific tokens
              if (XENFT_DEBUG && (tid == '64010' || tid == '64091')) {
                const verifyRow = await getByTokenId(db, tid);
                console.log(`[XENFT DEBUG] Token ${tid} - Verified after event save:`, {
                  Xenft_id: verifyRow?.Xenft_id,
                  tokenId: verifyRow?.tokenId,
                  redeemed: verifyRow?.redeemed,
                  actions: verifyRow?.actions?.length
                });
              }
            }
          }
        }
        debugLog(`[XENFT DEBUG] ========== EndTorrent Event Scan Complete ==========`);
      } catch (e) {
        if (window.__wenxenScanCancelRequested) return;
        incompleteClaims++;
        debugLog("[XENFT] EndTorrent event scan failed:", e);
      }
    }

    // The unified scan refreshes once after all selected scanners finish.
    if (!window.__scanUnifiedActive && typeof window.refreshUnified === "function") {
      try { await window.refreshUnified(); } catch {}
    }

    // Clear process progress on successful completion
    for (let i = 0; i < addresses.length; i++) {
      const addr = addresses[i];
      await clearProcessProgress(db, addr);
    }
    debugLog(`[XENFT] Scan completed successfully for all addresses - cleared process progress`);

    ui?.setSource();
    if (incompleteClaims) {
      showPersistentToast(`XENFT claim checks failed for ${incompleteClaims} of ${addresses.length} addresses. Check your RPCs and scan again.`);
    }
    ui?.setStage('complete', incompleteClaims ? 'XENFT claim checks incomplete' : 'XENFT scan complete');
    if (!window.__scanUnifiedActive) setTimeout(() => ui?.show(false), 1200);

  }



  // Export
  window.xenft = {
    get CONTRACT_ADDRESS() { return getContractAddress(); },
    openDB,
    getAll,
    scan,
  };
  
  // Initialize fast scan setting on page load
  document.addEventListener('DOMContentLoaded', () => {
    const fastScanCheckbox = document.getElementById('useFastXenftScan');
    if (fastScanCheckbox) {
      // Load saved setting (default to true for fast scan, chain-specific)
      const key = window.chainManager?.getStorageKey('useFastXenftScan') || 'useFastXenftScan';
      const savedSetting = localStorage.getItem(key);
      if (savedSetting !== null) {
        fastScanCheckbox.checked = savedSetting === 'true';
      } else {
        fastScanCheckbox.checked = true; // Default to fast scan
      }

      // Save setting when changed
      fastScanCheckbox.addEventListener('change', () => {
        const key = window.chainManager?.getStorageKey('useFastXenftScan') || 'useFastXenftScan';
        localStorage.setItem(key, fastScanCheckbox.checked.toString());
      });
    }
  });
})();
