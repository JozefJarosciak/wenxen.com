// === Stake XENFTs module (Etherscan-Optimized with Incremental Scanning) ===========================
// Scans the Stake XENFT contract and stores rows in IndexedDB.
// Exposes window.xenftStake = { CONTRACT_ADDRESS, openDB, getAll, scan, reconcile }.
//
// Key behavior per user request:
//   • Uses incremental scanning (resume from last block) for speed.
//   • Tracks transfers between addresses to update ownership correctly.
//   • Ignore tokenURI.maturity for Stake XENFTs.
//   • Derive maturity strictly as: maturityTs = first_mint_tx.timestamp + term_days * 86400
//   • If a token is ended/claimed, append an action and set status "Claimed", but DO NOT clobber
//     original APY/term/maturity (preserve earlier non-zero values).
//   • Actions include endStake with txHash/timeStamp when available.

(function(){
  const XENFT_STAKE_DEBUG = false;
  const debugLog = (...args) => {
    if (XENFT_STAKE_DEBUG || window.DEBUG_XENFT_STAKE) console.log(...args);
  };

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

  // Get chain-specific contract address
  const getContractAddress = () => {
    return window.chainManager?.getContractAddress('XENFT_STAKE') || 
           "0xfEdA03b91514D31b435d4E1519Fd9e699C29BbFC"; // Ethereum fallback
  };
  
  const getContractCreationBlock = () =>
    window.chainManager?.getDeploymentBlock?.('XENFT_STAKE') ||
    window.chainManager?.getXenDeploymentBlock?.() ||
    16339900;
  const ZERO_ADDR = "0x0000000000000000000000000000000000000000";

  const getDefaultRpc = () => window.chainManager?.getCurrentConfig?.()?.rpcUrls?.default ||
    'https://ethereum-rpc.publicnode.com';

  // ABI moved to ./ABI/xenft-stake-ABI.js as window.xenftStakeAbi

  // --- small utils ---
  // cleanHexAddr function now provided by js/utils/stringUtils.js module

  function getAddressesFromSettings(){
    const el = document.getElementById("ethAddress");
    const raw = (el?.value || localStorage.getItem("ethAddress") || "").trim();
    const text = window.normalizeMultiLineValue ? window.normalizeMultiLineValue(raw, 'address') : raw;
    if (el) el.value = text;
    return window.splitMultiLineValue ? window.splitMultiLineValue(text, 'address') : text.split(/\s+|\n+/).map(s=>s.trim()).filter(Boolean);
  }

  function getRpcList(){
    const ta = document.getElementById("customRPC");
    if (ta && ta.value.trim()) {
      ta.value = window.normalizeMultiLineValue ? window.normalizeMultiLineValue(ta.value, 'rpc') : ta.value.trim();
      return window.splitMultiLineValue ? window.splitMultiLineValue(ta.value, 'rpc') : String(ta.value.trim()).split(/\s+|\n+/).map(s => s.trim()).filter(Boolean);
    }
    if (window.chainManager) {
      const rpcs = window.chainManager.getRPCEndpoints();
      return rpcs.length > 0 ? rpcs : [getDefaultRpc()];
    }
    const raw = getDefaultRpc();
    return window.splitMultiLineValue ? window.splitMultiLineValue(raw, 'rpc') : String(raw).split(/\s+|\n+/).map(s => s.trim()).filter(Boolean);
  }

  function newWeb3(){
    const rpcList = getRpcList();
    const provider = new window.Web3.providers.HttpProvider(rpcList[0]);
    const w3 = new window.Web3(provider);
    w3.__rpcList = rpcList;
    w3.__rpcIndex = 0;
    return w3;
  }
  function rotateRpc(w3){
    if (!w3.__rpcList || !w3.__rpcList.length) return;
    w3.__rpcIndex = (w3.__rpcIndex + 1) % w3.__rpcList.length;
    const next = w3.__rpcList[w3.__rpcIndex];
    try { w3.setProvider(new window.Web3.providers.HttpProvider(next)); } catch {}
  }

  async function withRetry(w3, label, fn, { ui, target = w3, onRetry } = {}){
    const max = Math.max(6, (w3.__rpcList?.length || 4) * 2);
    let lastErr;
    for (let i=0;i<max;i++){
      if (i > 0) onRetry?.(i + 1, max);
      try {
        return ui ? await ui.withRpc(target, fn) : await fn();
      } catch(e) {
        ui?.scanSignal?.throwIfAborted();
        lastErr = e;
        await new Promise(r=>setTimeout(r, 200));
        rotateRpc(w3);
      }
    }
    throw new Error(label + " failed across RPCs: " + (lastErr?.message || lastErr));
  }

  function findAttr(attrs, nameLike){
    if (!Array.isArray(attrs)) return null;
    const key = String(nameLike).toLowerCase();
    const hit = attrs.find(a => String(a?.trait_type||'').toLowerCase().includes(key));
    return hit || null;
  }

  function parseNumLoose(v){
    if (v == null || typeof v === 'object') return NaN;
    const s = String(v).replace(/[,_]/g, '').replace(/[^\d.\-]/g, '');
    return parseFloat(s);
  }

  function extractJsonFromDataUri(uri){
    try{
      if (typeof uri !== 'string') return {};
      if (uri.startsWith('data:application/json;base64,')) {
        const b64 = uri.split('base64,')[1] || '';
        const json = atob(b64);
        return JSON.parse(json);
      }
      if (uri.startsWith('data:application/json,')) {
        const raw = decodeURIComponent(uri.split('data:application/json,')[1] || '{}');
        return JSON.parse(raw);
      }
      if (uri.trim().startsWith('{')) return JSON.parse(uri);
    }catch(e){}
    return {};
  }

  // --- IndexedDB ---
  const STORE_STAKES = "stakes";
  const STORE_STATE = "scanState";
  const DB_VERSION = 3;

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

  function openDB(){
    return new Promise((resolve, reject) => {
      // Get chain-specific database name
      const currentChain = window.chainManager?.getCurrentChain?.() || 'ETHEREUM';
      const chainPrefix = getChainPrefix(currentChain);
      const dbName = window.chainManager?.getDatabaseName?.('xenft_stake', currentChain) || `${chainPrefix}_DB_XenftStake`;
      
      const req = indexedDB.open(dbName, DB_VERSION);
      req.onupgradeneeded = e => {
        const db = e.target.result;
        const tx = e.target.transaction;
        if (!db.objectStoreNames.contains(STORE_STAKES)) {
          db.createObjectStore(STORE_STAKES, { keyPath: "tokenId" });
        }
        if (!db.objectStoreNames.contains(STORE_STATE)) {
          db.createObjectStore(STORE_STATE, { keyPath: "address" });
        }
        if (!db.objectStoreNames.contains("processProgress")) {
          db.createObjectStore("processProgress", { keyPath: "address" });
        }
        ensureSummaryStores(db, tx);
      };
      req.onsuccess = e => {
        const db = e.target.result;
        // Verify that the stakes store has the correct keyPath
        if (db.objectStoreNames.contains(STORE_STAKES)) {
          const transaction = db.transaction(STORE_STAKES, 'readonly');
          const store = transaction.objectStore(STORE_STAKES);
          if (store.keyPath !== 'tokenId') {
            console.warn(`[XENFT Stake] Database has wrong keyPath for stakes store: ${store.keyPath}, expected 'tokenId'. Recreating database...`);
            db.close();
            // Delete and recreate database with correct schema
            const deleteReq = indexedDB.deleteDatabase(dbName);
            deleteReq.onsuccess = () => {
              openDB().then(resolve).catch(reject);
            };
            deleteReq.onerror = () => reject(deleteReq.error);
            return;
          }
        }
        resolve(db);
      };
      req.onerror   = e => reject(e.target.error);
    });
  }
  function save(db, row){
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_STAKES, "readwrite");
      tx.objectStore(STORE_STAKES).put(row).onsuccess = () => resolve();
      tx.onerror = e => reject(e);
    });
  }
  async function getAll(db){
    try {
      if (!db.objectStoreNames.contains(STORE_STAKES)) {
        console.error(`[XENFT Stake] Store '${STORE_STAKES}' not found in database. Available stores:`, Array.from(db.objectStoreNames));
        return [];
      }

      const out = [];
      let range = null;
      const batchSize = 500;

      while (true) {
        const { rows, keys } = await new Promise((resolve, reject) => {
          const tx = db.transaction(STORE_STAKES, "readonly");
          const store = tx.objectStore(STORE_STAKES);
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
        out.push(...rows);
        if (rows.length < batchSize || !keys.length) break;
        range = IDBKeyRange.lowerBound(keys[keys.length - 1], true);
        await (window.yieldToUi?.() || new Promise(resolve => setTimeout(resolve, 0)));
      }

      return out;
    } catch (error) {
      console.error(`[XENFT Stake] Error accessing store '${STORE_STAKES}':`, error);
      return [];
    }
  }
  function getByTokenId(db, tokenId){
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_STAKES, "readonly");
      tx.objectStore(STORE_STAKES).get(String(tokenId)).onsuccess = e => resolve(e.target.result || null);
      tx.onerror = e => reject(e);
    });
  }

  function isOwnerOfMissingTokenError(error) {
    const text = String(error?.message || error || '').toLowerCase();
    return text.includes('invalid token id') ||
      text.includes('nonexistent token') ||
      text.includes('owner query for nonexistent token') ||
      text.includes('erc721: invalid token id');
  }

  async function reconcileStoredRows(db, w3, contract, addresses, ui, onProgress) {
    const list = Array.isArray(addresses) ? addresses : [addresses];
    const owners = new Set(list.filter(Boolean).map(cleanHexAddr));
    ui?.setSource();
    ui?.setStage('verifying', 'Verifying Stake XENFT ownership');
    const rows = await getAll(db);
    const pending = rows.filter(row => {
      const owner = cleanHexAddr(row?.owner);
      return owner && (!owners.size || owners.has(owner)) &&
        String(row.status || '').toLowerCase() !== 'claimed' && String(row.tokenId || '').trim();
    });
    const nowSec = Math.floor(Date.now() / 1000);
    let changed = 0;
    let checked = 0;
    onProgress?.(checked, pending.length);
    for (const row of pending) {
      const addr = cleanHexAddr(row.owner);
      const tokenId = String(row.tokenId).trim();

      try {
        const onChainOwner = cleanHexAddr(await withRetry(
          w3,
          `ownerOf Stake XENFT #${tokenId}`,
          () => contract.methods.ownerOf(tokenId).call(),
          { ui, target: contract, onRetry: (attempt, max) => onProgress?.(checked, pending.length, attempt, max) }
        ));

        if (onChainOwner && onChainOwner !== addr) {
          row.owner = onChainOwner;
          await save(db, row);
          changed++;
        }
      } catch (error) {
        ui?.scanSignal?.throwIfAborted();
        if (!isOwnerOfMissingTokenError(error)) {
          debugLog(`[StakeXENFT] ownerOf reconciliation failed for #${tokenId}:`, error);
          continue;
        }

        row.status = 'Claimed';
        if (!Array.isArray(row.actions)) row.actions = [];
        if (!row.actions.some(action => action?.type === 'endStake')) {
          row.actions.push({
            type: 'endStake',
            hash: null,
            timeStamp: nowSec,
            reconciled: true
          });
        }
        await save(db, row);
        changed++;
      } finally {
        checked++;
        onProgress?.(checked, pending.length);
      }

      if (checked % 10 === 0) {
        await (window.yieldToUi?.() || new Promise(resolve => setTimeout(resolve, 0)));
      }
    }

    if (changed) {
      debugLog(`[StakeXENFT] Reconciled ${changed} stored row(s)`);
    }
    return changed;
  }

  // --- DB Scan State Helpers ---
  async function getScanState(db, address) {
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(STORE_STATE, "readonly");
        const store = tx.objectStore(STORE_STATE);
        const req = store.get(cleanHexAddr(address));
        req.onsuccess = e => resolve(e.target.result || null);
        req.onerror = e => reject(e.target.error);
      } catch (e) { resolve(null); }
    });
  }
  async function putScanState(db, address, lastScannedBlock) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_STATE, "readwrite");
      tx.objectStore(STORE_STATE).put({
        address: cleanHexAddr(address),
        lastScannedBlock: Number(lastScannedBlock) || 0,
        updatedAt: Date.now()
      }).onsuccess = () => resolve();
      tx.onerror = e => reject(e.target.error);
    });
  }
  async function clearScanState(db, address) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_STATE, "readwrite");
      tx.objectStore(STORE_STATE).delete(cleanHexAddr(address)).onsuccess = () => resolve();
      tx.onerror = e => reject(e.target.error);
    });
  }

  // Process progress tracking for crash recovery
  async function getProcessProgress(db, address) {
    return new Promise((resolve, reject) => {
      // Check if the processProgress object store exists before attempting transaction
      if (!db.objectStoreNames.contains("processProgress")) {
        console.warn("[XENFT Stake Scanner] processProgress object store not found, returning null progress");
        resolve(null);
        return;
      }

      try {
        const tx = db.transaction("processProgress", "readonly");
        tx.objectStore("processProgress").get(cleanHexAddr(address)).onsuccess = e => resolve(e.target.result || null);
        tx.onerror = e => reject(e.target.error);
      } catch (error) {
        console.warn("[XENFT Stake Scanner] Error getting process progress:", error);
        resolve(null); // Return null progress if unable to read
      }
    });
  }

  async function saveProcessProgress(db, address, lastProcessedTxIndex, lastProcessedTxHash, totalProcessed) {
    return new Promise((resolve, reject) => {
      // Check if the processProgress object store exists before attempting transaction
      if (!db.objectStoreNames.contains("processProgress")) {
        console.warn("[XENFT Stake Scanner] processProgress object store not found, skipping save operation");
        resolve();
        return;
      }

      try {
        const tx = db.transaction("processProgress", "readwrite");
        const progress = {
          address: cleanHexAddr(address),
          lastProcessedTxIndex: Number(lastProcessedTxIndex) || 0,
          lastProcessedTxHash: String(lastProcessedTxHash || ""),
          totalProcessed: Number(totalProcessed) || 0,
          updatedAt: Date.now()
        };
        tx.objectStore("processProgress").put(progress).onsuccess = () => resolve();
        tx.onerror = e => reject(e.target.error);
      } catch (error) {
        console.warn("[XENFT Stake Scanner] Error saving process progress:", error);
        resolve(); // Don't fail the entire scan if progress saving fails
      }
    });
  }

  async function clearProcessProgress(db, address) {
    return new Promise((resolve, reject) => {
      // Check if the processProgress object store exists before attempting transaction
      if (!db.objectStoreNames.contains("processProgress")) {
        console.warn("[XENFT Stake Scanner] processProgress object store not found, skipping clear operation");
        resolve();
        return;
      }

      try {
        const tx = db.transaction("processProgress", "readwrite");
        tx.objectStore("processProgress").delete(cleanHexAddr(address)).onsuccess = () => resolve();
        tx.onerror = e => reject(e.target.error);
      } catch (error) {
        console.warn("[XENFT Stake Scanner] Error clearing process progress:", error);
        resolve(); // Don't fail the entire scan if progress clearing fails
      }
    });
  }


  // --- Explorer helper: Fetch NFT transfers in a specific block range ---
  async function fetchStakeTxsInRange(userAddress, apiKey, startBlock, endBlock) {
    const contractAddr = getContractAddress(); // Get current chain's contract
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
    
    // Use Etherscan V2 multichain API for all chains (including Base with chainId 8453)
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

        if (data.status === "1" && Array.isArray(data.result)) {
          return data.result; // SUCCESS: Got transactions
        }

        if (data.status === "0" && data.message && data.message.toLowerCase().includes('no transactions found')) {
          return []; // SUCCESS: No transactions in this range is a valid response
        }

        if (data.status === "0" && data.result && typeof data.result === 'string' && data.result.toLowerCase().includes('rate limit')) {
          if (attempt < MAX_ATTEMPTS) {
            await new Promise(r => setTimeout(r, 750 * attempt));
            continue;
          }
        }

        throw new Error(`Etherscan API Error: ${data.message || 'Unknown error'} - ${data.result}`);

      } catch (error) {
        console.error(`[StakeXENFT] Attempt ${attempt}/${MAX_ATTEMPTS} to fetch txs failed:`, error.message);
        if (attempt >= MAX_ATTEMPTS) {
          throw error;
        }
        await new Promise(r => setTimeout(r, 500 * attempt));
      }
    }
    return [];
  }


  // --- Main Scan Function ---
  async function scan({ forceRescan = !!document.getElementById('forceRescan')?.checked } = {}){
    const addresses = getAddressesFromSettings();
    const etherscanApiKey = document.getElementById("etherscanApiKey")?.value.trim();

    if (!addresses.length) {
      alert("Add at least one address in Settings to scan Stake XENFTs.");
      return;
    }
    if (!etherscanApiKey) {
      alert("An Etherscan Multichain API Key is required for this fast scan method. Please add one in Settings.");
      return;
    }

    const w3 = newWeb3();
    const db = await openDB();
    const contractAddr = getContractAddress(); // Get current chain's contract
    const c  = new w3.eth.Contract(window.xenftStakeAbi, contractAddr);
    
    // Log current chain and contract for debugging
    const currentChain = window.chainManager?.getCurrentChain?.() || 'ETHEREUM';
    debugLog(`[XENFT Stake Scanner] Starting scan on ${currentChain} with contract ${contractAddr}`);

    const ui = window.progressUI;
    ui?.show(true);
    ui?.setType('Stake XENFTs');

    for (let aIndex = 0; aIndex < addresses.length; aIndex++){
      ui.scanSignal?.throwIfAborted();
      const addr = cleanHexAddr(addresses[aIndex]);
      try {
        ui?.setAddress(aIndex + 1, addresses.length, addr);
        ui?.setStage('fetching', 'Reading latest block');
        // Fetch latest block for each address to ensure freshness
        const latestBlock = await withRetry(w3, 'getBlockNumber', () => w3.eth.getBlockNumber(), { ui });

        if (forceRescan) {
          await clearScanState(db, addr);
        }

        const scanState = await getScanState(db, addr);
        const creationBlock = getContractCreationBlock();
        const startBlock = scanState ? scanState.lastScannedBlock + 1 : creationBlock;

        if (startBlock > latestBlock && !forceRescan) {
          await reconcileStoredRows(db, w3, c, addr, ui);
          ui?.setSource();
          ui?.setStage('complete', 'Stake XENFTs are up to date');
          await new Promise(r => setTimeout(r, 500));
          continue;
        }

        ui?.setStage('fetching', 'Fetching Stake XENFT transfers', null, null, `Blocks ${startBlock}–${latestBlock}`);
        ui?.setSource('Explorer', 'Etherscan');
        const newTxs = await fetchStakeTxsInRange(addr, etherscanApiKey, startBlock, latestBlock);

        if (!newTxs.length) {
          await reconcileStoredRows(db, w3, c, addr, ui);
          ui.scanSignal?.throwIfAborted();
          await putScanState(db, addr, latestBlock);
          ui?.setSource();
          ui?.setStage('complete', 'No new Stake XENFT activity');
          await new Promise(r => setTimeout(r, 500));
          continue;
        }

        ui?.setSource();
        ui?.setStage('processing', 'Processing Stake XENFT transfers', 0, newTxs.length);

        // Get process progress for crash recovery
        let processProgress = null;
        let startFromIndex = 0;
        if (!forceRescan) {
          processProgress = await getProcessProgress(db, addr);
          if (processProgress && processProgress.lastProcessedTxHash) {
            const resumeIndex = newTxs.findIndex(tx => tx.hash === processProgress.lastProcessedTxHash);
            if (resumeIndex !== -1) {
              startFromIndex = resumeIndex + 1; // Start after the last processed transaction
            }
          }
        } else {
          await clearProcessProgress(db, addr);
        }

        let _startedAt = Date.now();
        let _lastUi = 0;

        for (let i=startFromIndex; i < newTxs.length; i++) {
          ui.scanSignal?.throwIfAborted();
          const tx = newTxs[i];
          const tokenId = String(tx.tokenID);

          const done = i + 1;
          ui?.setStage('processing', 'Processing Stake XENFT transfers', i, newTxs.length, `Token #${tokenId}`);
          const now = Date.now();
          if (now - _lastUi > 300) {
            const elapsed = (now - _startedAt) / 1000;
            const rate = done / Math.max(1, elapsed);
            const remain = Math.max(0, newTxs.length - done);
            const eta = rate > 0 ? remain / rate : 0;
            ui?.setEta(eta);
            _lastUi = now;
          }

          // Yield to browser every 10 transactions to prevent UI freezing
          if (i % 10 === 0) {
            await new Promise(resolve => setTimeout(resolve, 1));
          }

          const isMint = tx.to.toLowerCase() === addr.toLowerCase();
          const isClaim = tx.from.toLowerCase() === addr.toLowerCase() && tx.to.toLowerCase() === ZERO_ADDR;
          const isTransferOut = tx.from.toLowerCase() === addr.toLowerCase() && !isClaim;

          let existing = await getByTokenId(db, tokenId);

          if (isMint && !existing) {
            try {
              const uri = await withRetry(w3, `tokenURI for #${tokenId}`, () => c.methods.tokenURI(tokenId).call(), { ui, target: c });
              const meta = extractJsonFromDataUri(uri);
              const attrs = Array.isArray(meta?.attributes) ? meta.attributes : [];

              let amount = parseNumLoose(findAttr(attrs, 'amount')?.value);
              let amountWei;
              let term = parseNumLoose(findAttr(attrs, 'term')?.value);
              let apy = parseNumLoose(findAttr(attrs, 'apy')?.value);

              if (!Number.isFinite(term) || term <= 0) {
                try {
                  const txDetails = await window.progressUI.withRpc(w3, () => w3.eth.getTransaction(tx.hash));
                  if (txDetails && typeof txDetails.input === 'string' && txDetails.input.slice(0,10).toLowerCase() === '0xd7fa023d') {
                    const { 0: amt, 1: t } = w3.eth.abi.decodeParameters(['uint256','uint256'], '0x' + txDetails.input.slice(10));
                    term = Number(t);
                    amountWei = String(amt);
                    amount = w3.utils.fromWei(amountWei, 'ether');
                  }
                } catch (e) { ui.scanSignal?.throwIfAborted(); }
              }

              const mintTs = Number(tx.timeStamp);
              const computedMaturityTs = mintTs + (term > 0 ? term * 86400 : 0);
              const nowSec = Math.floor(Date.now()/1000);
              const status = (computedMaturityTs > 0 && computedMaturityTs <= nowSec) ? "Claimable" : "Maturing";

              let Maturity_Date_Fmt = "", maturityDateOnly = "";
              const dt = (window.luxon ? window.luxon.DateTime.fromSeconds(computedMaturityTs) : null);
              if (dt?.isValid) {
                Maturity_Date_Fmt = dt.toFormat("yyyy LLL dd, hh:mm a");
                maturityDateOnly  = dt.toFormat("yyyy-MM-dd");
              }

              const newRow = {
                tokenId,
                owner: addr,
                amount: String(amount || "0"),
                amountWei,
                term: term || 0,
                apy: apy || 0,
                startTs: mintTs || 0,
                maturityTs: computedMaturityTs || 0,
                status,
                Maturity_Date_Fmt,
                maturityDateOnly,
                actions: []
              };
              await save(db, newRow);
              // Save progress after each transaction for crash recovery
              await saveProcessProgress(db, addr, i, tx.hash, i + 1);

            } catch (e) {
              console.error(`[StakeXENFT] Failed to process new mint for token #${tokenId}.`, e);
            }
          } else if (isClaim && existing && existing.status !== "Claimed") {
            existing.status = "Claimed";
            const claimAction = { type: "endStake", hash: tx.hash, timeStamp: Number(tx.timeStamp) };
            if (!Array.isArray(existing.actions)) existing.actions = [];
            if (!existing.actions.some(a => a.hash === tx.hash)) {
              existing.actions.push(claimAction);
            }
            await save(db, existing);
            // Save progress after each transaction for crash recovery
            await saveProcessProgress(db, addr, i, tx.hash, i + 1);
          } else if (isTransferOut && existing && existing.owner.toLowerCase() === addr.toLowerCase()) {
            existing.owner = cleanHexAddr(tx.to);
            await save(db, existing);
            // Save progress after each transaction for crash recovery
            await saveProcessProgress(db, addr, i, tx.hash, i + 1);
          } else {
            // Save progress even for transactions that don't result in changes
            await saveProcessProgress(db, addr, i, tx.hash, i + 1);
          }
        }
        await reconcileStoredRows(db, w3, c, addr, ui);
        ui.scanSignal?.throwIfAborted();
        await putScanState(db, addr, latestBlock);
        // Clear progress on successful completion of address scanning
        await clearProcessProgress(db, addr);
        debugLog(`[XENFT Stake] Scan completed successfully for ${addr} - cleared process progress`);
      } catch (error) {
        if (ui.scanSignal?.aborted) return;
        console.error(`Failed to complete scan for address ${addr}:`, error);
        ui?.setStage('paused', 'Could not scan address');
      }
    }

    ui?.setSource();
    ui?.setStage('complete', 'Stake XENFT scan finished');
    if (!window.__scanUnifiedActive) setTimeout(() => ui?.show(false), 1200);
  }

  async function reconcile(addresses, onProgress) {
    const configured = addresses === undefined ? getAddressesFromSettings() : addresses;
    const w3 = newWeb3();
    const db = await openDB();
    const contractAddr = getContractAddress();
    const c = new w3.eth.Contract(window.xenftStakeAbi, contractAddr);
    try {
      return await reconcileStoredRows(db, w3, c, configured, null, onProgress);
    } finally {
      try { db.close(); } catch (_) {}
    }
  }

  // Export
  window.xenftStake = { 
    get CONTRACT_ADDRESS() { return getContractAddress(); }, 
    openDB, 
    getAll, 
    scan,
    reconcile
  };
})();
