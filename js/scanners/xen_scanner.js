// === Regular XEN Stakes scanner (contract-only, ratelimited, FIXED decode) ====
// Fix: decode log `data` with w3.eth.abi (window.Web3.eth.abi can be undefined in some builds)
// Result: amount/term are now populated; maturity/status render correctly in table + calendar.
(function () {
  const FALLBACK_CONTRACT_ADDRESS = "0x06450dee7fd2fb8e39061434babcfc05599a6fb8";
  const getXenContractAddress = () => (window.chainManager?.getContractAddress('XEN_CRYPTO') ||
    window.appConfig?.contracts?.XEN_ETH ||
    FALLBACK_CONTRACT_ADDRESS).toLowerCase();
  const getDefaultRpc = () => window.chainManager?.getCurrentConfig?.()?.rpcUrls?.default ||
    window.appConfig?.rpc?.DEFAULT_RPC ||
    "https://ethereum-rpc.publicnode.com";
  const getMinContractBlock = () => window.chainManager?.getDeploymentBlock?.('XEN_CRYPTO') || window.chainManager?.getXenDeploymentBlock?.() || 15704871;
  const SCAN_BACKTRACK_BLOCKS = 1000;
  const XEN_STAKE_DEBUG = false;
  const debugLog = (...args) => {
    if (XEN_STAKE_DEBUG || window.DEBUG_XEN_STAKE) console.log(...args);
  };

  // Throttle (more conservative - 3 req/sec to avoid rate limits)
  const RATE_PER_SEC = 3;
  const MIN_INTERVAL_MS = Math.ceil(1000 / RATE_PER_SEC);
  let __lastCallAt = 0;
  async function throttle() {
    const now = Date.now();
    const wait = Math.max(0, __lastCallAt + MIN_INTERVAL_MS - now);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    __lastCallAt = Date.now();
  }

  // Utils
  // cleanHexAddr function now provided by js/utils/stringUtils.js module
  // padTopicAddress, fmtLocalDateTime, and dayKeyLocal functions now provided by modules
  // padTopicAddress -> js/utils/stringUtils.js
  // fmtLocalDateTime, dayKeyLocal -> js/utils/dateUtils.js

  // Ensure functions are available
  const cleanHexAddr = window.cleanHexAddr || (addr => String(addr || "").trim().toLowerCase());
  const padTopicAddress = window.padTopicAddress || (addr => "0x" + "0".repeat(24) + addr.replace(/^0x/, "").toLowerCase());
  const fmtLocalDateTime = window.fmtLocalDateTime || (ts => new Date(ts * 1000).toLocaleString());
  const dayKeyLocal = window.dayKeyLocal || (ts => new Date(ts * 1000).toISOString().split('T')[0]);

  // IDB
  const STORE="stakes", STORE_ST="scanState";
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
  function openDB(){return new Promise((resolve,reject)=>{
    // Get chain-specific database name from chainManager
    const dbName = window.chainManager?.getDatabaseName('xen_stake') || 'ETH_DB_XenStake';
    // Version 3: adds summary stores. The upgrade handler is
    // idempotent (uses !contains checks) so older v1 DBs gain the missing
    // stores without losing existing stakes/scanState data.
    const req=indexedDB.open(dbName,DB_VERSION);
    req.onupgradeneeded=e=>{const db=e.target.result;
      const tx=e.target.transaction;
      debugLog(`[XenStake] Database upgrade needed for ${dbName}, creating stores...`);
      if(!db.objectStoreNames.contains(STORE)){const os=db.createObjectStore(STORE,{keyPath:"id"}); os.createIndex("byOwner","owner",{unique:false});}
      if(!db.objectStoreNames.contains(STORE_ST)){db.createObjectStore(STORE_ST,{keyPath:"address"});}
      if(!db.objectStoreNames.contains("processProgress")){db.createObjectStore("processProgress",{keyPath:"address"});}
      ensureSummaryStores(db, tx);
    };
    req.onsuccess=()=>{
      const db = req.result;
      // Check if required stores exist, if not, need to recreate database with higher version
      if (!db.objectStoreNames.contains(STORE)) {
        console.warn(`[XenStake] Database ${dbName} exists but missing required stores. Attempting to recreate...`);
        db.close();
        // Delete and recreate database
        const deleteReq = indexedDB.deleteDatabase(dbName);
        deleteReq.onsuccess = () => {
          // Recursively call openDB to recreate with upgrade
          openDB().then(resolve).catch(reject);
        };
        deleteReq.onerror = () => reject(deleteReq.error);
        return;
      }
      resolve(db);
    };
    req.onerror=()=>reject(req.error);
  });}
  function getByOwner(db, owner){return new Promise((resolve,reject)=>{
    const tx=db.transaction(STORE,"readonly"); const idx=tx.objectStore(STORE).index("byOwner");
    const req=idx.getAll(owner); req.onsuccess=()=>resolve(req.result||[]); req.onerror=()=>reject(req.error);
  });}
  function saveRow(db,row){return new Promise((resolve,reject)=>{
    if(!row||!row.id){console.warn("[XenStake] Not saving row without id:",row); resolve(); return;}
    const tx=db.transaction(STORE,"readwrite"); tx.objectStore(STORE).put(row).onsuccess=()=>resolve(); tx.onerror=e=>reject(e.target.error);
  });}
  function getScanState(db,address){address=cleanHexAddr(address);return new Promise((resolve,reject)=>{
    const tx=db.transaction(STORE_ST,"readonly"); tx.objectStore(STORE_ST).get(address).onsuccess=e=>resolve(e.target.result||null); tx.onerror=e=>reject(e.target.error);
  });}
  function putScanState(db,address,last){address=cleanHexAddr(address);return new Promise((resolve,reject)=>{
    const tx=db.transaction(STORE_ST,"readwrite"); tx.objectStore(STORE_ST).put({address,lastScannedBlock:Number(last)||0}).onsuccess=()=>resolve(); tx.onerror=e=>reject(e.target.error);
  });}

  function putScanStateWithTransactions(db,address,lastScannedBlock,lastTransactionBlock){address=cleanHexAddr(address);return new Promise((resolve,reject)=>{
    const tx=db.transaction(STORE_ST,"readwrite");
    const store=tx.objectStore(STORE_ST);

    // Get existing state to preserve lastTransactionBlock if not provided
    const getRequest=store.get(address);
    getRequest.onsuccess=()=>{
      const existing=getRequest.result||{};
      const newState={
        address,
        lastScannedBlock:Number(lastScannedBlock)||0,
        lastTransactionBlock:lastTransactionBlock>0?lastTransactionBlock:(existing.lastTransactionBlock||0),
        lastScannedAt:Date.now()
      };
      store.put(newState).onsuccess=()=>resolve();
    };
    getRequest.onerror=e=>reject(e.target.error);
    tx.onerror=e=>reject(e.target.error);
  });}
  function clearScanState(db,address){address=cleanHexAddr(address);return new Promise((resolve,reject)=>{
    const tx=db.transaction(STORE_ST,"readwrite"); tx.objectStore(STORE_ST).delete(address).onsuccess=()=>resolve(); tx.onerror=e=>reject(e.target.error);
  });}

  // Process progress tracking for crash recovery
  function getProcessProgress(db,address){address=cleanHexAddr(address);return new Promise((resolve,reject)=>{
    const tx=db.transaction("processProgress","readonly"); tx.objectStore("processProgress").get(address).onsuccess=e=>resolve(e.target.result||null); tx.onerror=e=>reject(e.target.error);
  });}
  function saveProcessProgress(db,address,currentChunk,processedInChunk,totalProcessed,lastProcessedHash){address=cleanHexAddr(address);return new Promise((resolve,reject)=>{
    const tx=db.transaction("processProgress","readwrite");
    const progress={address,currentChunk:Number(currentChunk)||0,processedInChunk:Number(processedInChunk)||0,totalProcessed:Number(totalProcessed)||0,lastProcessedHash:lastProcessedHash||"",updatedAt:Date.now()};
    tx.objectStore("processProgress").put(progress).onsuccess=()=>resolve(); tx.onerror=e=>reject(e.target.error);
  });}
  function clearProcessProgress(db,address){address=cleanHexAddr(address);return new Promise((resolve,reject)=>{
    const tx=db.transaction("processProgress","readwrite"); tx.objectStore("processProgress").delete(address).onsuccess=()=>resolve(); tx.onerror=e=>reject(e.target.error);
  });}

  // Web3 + RPC
  function getRpcList(){const ta=document.getElementById("customRPC"); if(ta&&ta.value.trim()){ta.value=window.normalizeMultiLineValue?window.normalizeMultiLineValue(ta.value,"rpc"):ta.value.trim(); return window.splitMultiLineValue?window.splitMultiLineValue(ta.value,"rpc"):ta.value.trim().split(/\s+|\n+/).map(s=>s.trim()).filter(Boolean);} if(window.chainManager){const rpcs=window.chainManager.getRPCEndpoints(); return rpcs.length>0?rpcs:[getDefaultRpc()];} return [getDefaultRpc()];}
  function newWeb3(){const list=getRpcList(); const provider=new window.Web3.providers.HttpProvider(list[0]); const w3=new window.Web3(provider); w3.__rpcList=list; w3.__rpcIndex=0; return w3;}
  function rotateRpc(w3){ if(!w3.__rpcList||!w3.__rpcList.length) return; w3.__rpcIndex=(w3.__rpcIndex+1)%w3.__rpcList.length; const next=w3.__rpcList[w3.__rpcIndex]; try{w3.setProvider(new window.Web3.providers.HttpProvider(next));}catch{} }

  // Logs API
  async function fetchLogsOnce(apiKey, params){
    if (window.explorerApiClient?.fetchLogs) {
      try {
        const rows = await window.progressUI.waitForScan(() =>
          window.explorerApiClient.fetchLogs(params, apiKey, { attempts: 1, signal: window.progressUI.scanSignal }));
        return { status: "1", result: rows };
      } catch (error) {
        return { status: "0", message: error.message || "logs error", result: "" };
      }
    }

    const qs=new URLSearchParams(params).toString();
    // Use Etherscan V2 multichain API for all chains
    const chainId = window.chainManager?.getCurrentConfig()?.id || 1;
    const url=`https://api.etherscan.io/v2/api?chainid=${chainId}&module=logs&action=getLogs&${qs}&apikey=${apiKey}`;
    await throttle();

    // Add timeout to prevent hanging requests
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000); // 30 second timeout

    try {
      const res = await fetch(url, {
        signal: controller.signal
      });
      clearTimeout(timeoutId);

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json().catch(()=>({status:"0",message:"bad json"}));
      return data;
    } catch (error) {
      clearTimeout(timeoutId);
      if (error.name === 'AbortError') {
        console.error(`[XEN] Request timeout for URL: ${url}`);
        return {status:"0", message:"Request timeout"};
      }
      throw error;
    }
  }
  async function fetchLogsSplit(apiKey, params, sink, depth=0, attempt=1){
    try{
      const data=await fetchLogsOnce(apiKey, params);
      window.progressUI.scanSignal?.throwIfAborted();
      if (data.status==="1" && Array.isArray(data.result)) { sink.push(...data.result); return; }
      const msg=`${data.message||""} ${data.result||""}`;
      if (/Max calls per sec rate limit reached/i.test(msg)) {
        // Progressive backoff for rate limits - start with longer wait
        const backoff=Math.min(10000, 2000 + (1500 * attempt));
        console.warn(`Rate limit hit. Waiting ${backoff}ms before retry (attempt ${attempt})...`);
        await window.progressUI.waitForScan(() => new Promise(r => setTimeout(r, backoff)));
        return fetchLogsSplit(apiKey, params, sink, depth, attempt+1);
      }
      if (/window is too large|reduce the range/i.test(msg) && depth<18){
        const from=Number(params.fromBlock), to=Number(params.toBlock); if (!(Number.isFinite(from)&&Number.isFinite(to)&&to>from)) throw new Error(msg);
        const mid=Math.floor((from+to)/2);
        await fetchLogsSplit(apiKey, {...params, toBlock:String(mid)}, sink, depth+1, 1);
        await fetchLogsSplit(apiKey, {...params, fromBlock:String(mid+1)}, sink, depth+1, 1);
        return;
      }
      if (/no records found/i.test(msg)) return;
      throw new Error(msg||"logs error");
    } catch(e){
      window.progressUI.scanSignal?.throwIfAborted();
      if (attempt<=5){ const backoff=Math.min(5000, 800*attempt); await window.progressUI.waitForScan(() => new Promise(r => setTimeout(r, backoff))); return fetchLogsSplit(apiKey, params, sink, depth, attempt+1); }
      throw e;
    }
  }

  // --- Fast XEN Stakes scanning using unified method for all chains ---
  async function scanStakesEventBased(db, addr, etherscanApiKey, forceRescan = false) {
    const currentChain = window.chainManager?.getCurrentChain?.() || 'ETHEREUM';
    const ui = window.progressUI;
    // Starting event-based scanning

    try {
      // Use exact same Web3 instance creation as working scanner
      const w3 = newWeb3();

      // Get the correct contract address for current chain
      const xenContractAddress = getXenContractAddress();
      debugLog(`Using XEN contract: ${xenContractAddress} on ${currentChain}`);

      if (forceRescan) {
        await clearScanState(db, addr);
        await clearProcessProgress(db, addr);
      }

      ui?.setStage('fetching', 'Reading latest block');
      const latestBlock = Number(await window.progressUI.withRpc(w3, () => w3.eth.getBlockNumber()));
      const deploymentBlock = getMinContractBlock();
      const scanState = await getScanState(db, addr);
      const lastTransactionBlock = Number(scanState?.lastTransactionBlock || 0);
      const lastScannedBlock = Number(scanState?.lastScannedBlock || 0);
      const startBlock = forceRescan
        ? deploymentBlock
        : lastTransactionBlock > 0
          ? Math.max(lastTransactionBlock - SCAN_BACKTRACK_BLOCKS, deploymentBlock)
          : Math.max(deploymentBlock, lastScannedBlock + 1 - SCAN_BACKTRACK_BLOCKS);
      const endBlock = latestBlock;

      if (startBlock > endBlock) {
        await putScanStateWithTransactions(db, addr, endBlock, 0);
        return [];
      }

      // Get genesis timestamp for APY calculation
      const xen = new w3.eth.Contract(window.xenAbi, xenContractAddress);
      let genesisTs = window.chainManager?.getCurrentConfig()?.constants?.XEN_GENESIS_TIMESTAMP || 1665250163, SECONDS_IN_DAY = 86400;
      try { genesisTs = Number(await window.progressUI.withRpc(xen, () => xen.methods.genesisTs().call())) || genesisTs; } catch { console.warn(`XEN Stakes Scanner - Failed to fetch genesisTs from contract, using default ${genesisTs}`); }
      try { SECONDS_IN_DAY = Number(await window.progressUI.withRpc(xen, () => xen.methods.SECONDS_IN_DAY().call())) || 86400; } catch {}

      // APY calculation function (same as working scanner)
      const apyAt = (ts) => {
        const START = 20, END = 2, STEP = 90 * SECONDS_IN_DAY;
        const dec = Math.floor(Math.max(0, ts - genesisTs) / STEP);
        const apy = START - dec;
        return apy < END ? END : apy;
      };

      // Use exact same topic calculation as working scanner
      const topicStaked = w3.utils.sha3("Staked(address,uint256,uint256)");
      const topicWithdrawn = w3.utils.sha3("Withdrawn(address,uint256,uint256)");

      // Use exact same address padding as working scanner
      const userAddressTopic = padTopicAddress(addr);

      const stakes = forceRescan ? [] : await getByOwner(db, addr);
      const stakesById = new Map(stakes.map(stake => [stake.id, stake]));
      let lastBlockWithTransactions = 0;

      try {
        // Fetch Staked events using exact same method as working scanner
        const sinkStaked = [];
        ui?.setStage('fetching', 'Fetching stake events', 0, 2);
        ui?.setSource('Explorer', 'Etherscan');
        await fetchLogsSplit(etherscanApiKey, {
          fromBlock: String(startBlock),
          toBlock: String(endBlock),
          address: xenContractAddress,
          topic0: topicStaked,
          topic1: userAddressTopic
        }, sinkStaked);
        window.__scanLastActivityTs = Date.now();

        // Processing staked events

        for (const event of sinkStaked) {
          // Decode the event data like the working scanner does
          let amountWei = 0n, termDays = 0;
          try {
            const dataHex = event.data || "0x";
            const decoded = w3.eth.abi.decodeParameters(["uint256","uint256"], dataHex);
            amountWei = BigInt(decoded[0].toString());
            termDays = Number(decoded[1]) || 0;
          } catch(e) {
            console.warn(`XEN Stakes Scanner - Could not decode event data for ${event.transactionHash}:`, e);
          }

          const blockNumber = Number(BigInt(event.blockNumber));
          lastBlockWithTransactions = Math.max(lastBlockWithTransactions, blockNumber);
          const timeStamp = Number(BigInt(event.timeStamp || "0x0"));

          const TOK = 10n ** 18n;
          const amountTokens = (amountWei >= 0n) ? (amountWei / TOK) : 0n;
          const maturityTs = timeStamp + termDays * 86400;
          const apy = apyAt(timeStamp);
          const status = maturityTs <= Math.floor(Date.now() / 1000) ? "Claimable" : "Maturing";

          // Format dates using Luxon like other scanners for consistency
          let Maturity_Date_Fmt = "", maturityDateOnly = "";
          try {
            if (typeof window.luxon !== "undefined" && window.luxon.DateTime) {
              const dt = window.luxon.DateTime.fromSeconds(maturityTs);
              Maturity_Date_Fmt = dt.toFormat("yyyy LLL dd, hh:mm a");
              maturityDateOnly = dt.toFormat("yyyy-MM-dd");
              // Using Luxon formatting
            } else {
              // Luxon not available, using manual fallback
              // Manual fallback to match other scanners' format exactly
              const d = new Date(maturityTs * 1000);
              const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
              const day = String(d.getDate()).padStart(2, "0");
              let hour = d.getHours();
              const ampm = hour >= 12 ? "PM" : "AM";
              hour = hour % 12 || 12;
              const minute = String(d.getMinutes()).padStart(2, "0");

              Maturity_Date_Fmt = `${d.getFullYear()} ${months[d.getMonth()]} ${day}, ${String(hour).padStart(2, "0")}:${minute} ${ampm}`;
              maturityDateOnly = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${day}`;
              // Manual fallback formatting complete
            }
          } catch (e) {
            console.warn(`XEN Stakes Scanner - Date formatting error:`, e);
            // Manual fallback in case of error too
            const d = new Date(maturityTs * 1000);
            const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
            const day = String(d.getDate()).padStart(2, "0");
            let hour = d.getHours();
            const ampm = hour >= 12 ? "PM" : "AM";
            hour = hour % 12 || 12;
            const minute = String(d.getMinutes()).padStart(2, "0");

            Maturity_Date_Fmt = `${d.getFullYear()} ${months[d.getMonth()]} ${day}, ${String(hour).padStart(2, "0")}:${minute} ${ampm}`;
            maturityDateOnly = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${day}`;
            // Error fallback formatting complete
          }

          const stakeRow = {
            id: `${addr}-${event.transactionHash}`,
            owner: addr,
            amount: amountTokens.toString(),
            amountWei: amountWei.toString(),
            term: termDays,
            apy,
            startTs: timeStamp,
            maturityTs,
            Maturity_Date_Fmt,
            maturityDateOnly,
            SourceType: "Stake",
            status: status,
            Status: status,
            actions: [{ type: "stake", hash: event.transactionHash, timeStamp: timeStamp }]
          };

          if (!stakesById.has(stakeRow.id)) {
            stakes.push(stakeRow);
            stakesById.set(stakeRow.id, stakeRow);
          }
        }

        // Small delay to avoid rate limiting
        await new Promise(r => setTimeout(r, 200));

        // Fetch Withdrawn events using exact same method
        const sinkWithdrawn = [];
        ui?.setStage('fetching', 'Fetching stake events', 1, 2);
        await fetchLogsSplit(etherscanApiKey, {
          fromBlock: String(startBlock),
          toBlock: String(endBlock),
          address: xenContractAddress,
          topic0: topicWithdrawn,
          topic1: userAddressTopic
        }, sinkWithdrawn);
        window.__scanLastActivityTs = Date.now();

        debugLog(`[XenStake] ${addr.slice(0,8)} fetched ${stakes.length} Staked / ${sinkWithdrawn.length} Withdrawn events`);

        // XEN allows only one active stake per address at a time, so withdrawals
        // pair with stakes in chronological order (oldest unmatched stake first).
        // Sorting withdrawals by time avoids mis-paired timestamps when
        // Etherscan returns logs out of strict block order.
        const sortedWithdrawn = sinkWithdrawn.slice().sort((a, b) => {
          const ta = Number(BigInt(a.timeStamp || "0x0"));
          const tb = Number(BigInt(b.timeStamp || "0x0"));
          return ta - tb;
        });
        // Stakes array is already in chronological order from the Staked log scan,
        // so .find() returns the oldest stake that has no withdraw action yet.
        let pairedCount = 0, unpairedCount = 0;
        for (const event of sortedWithdrawn) {
          const withdrawBlock = Number(BigInt(event.blockNumber || "0x0"));
          lastBlockWithTransactions = Math.max(lastBlockWithTransactions, withdrawBlock);
          const withdrawTs = Number(BigInt(event.timeStamp || "0x0"));
          const withdrawHash = event.transactionHash;

          const activeStake = stakes.find(stake =>
            (stake.status === 'Maturing' || stake.status === 'Claimable') &&
            !(stake.actions && stake.actions.some(a => a.type === 'withdraw'))
          );
          if (activeStake) {
            const matured = (Number(activeStake.maturityTs) || 0) < withdrawTs;
            const newStatus = matured ? "Claimed" : "Ended Early";

            activeStake.status = newStatus;
            activeStake.Status = newStatus;

            // Add withdraw action
            if (!activeStake.actions.some(a => a.hash === withdrawHash)) {
              activeStake.actions.push({
                type: "withdraw",
                hash: withdrawHash,
                timeStamp: withdrawTs,
              });
            }
            pairedCount++;
          } else {
            unpairedCount++;
            console.warn(`[XenStake] Withdraw at ts=${withdrawTs} (tx=${withdrawHash?.slice(0,10)}…) had no matching unclosed stake`);
          }
        }
        debugLog(`[XenStake] ${addr.slice(0,8)} matched ${pairedCount}/${sortedWithdrawn.length} withdrawals (${unpairedCount} unpaired)`);

      } catch (error) {
        window.progressUI.scanSignal?.throwIfAborted();
        console.error(`XEN Stakes Scanner - Error using fetchLogsSplit:`, error);
        return null; // Signal fallback needed
      }

      // Event scan complete
      await putScanStateWithTransactions(db, addr, endBlock, lastBlockWithTransactions);
      return stakes;

    } catch (error) {
      window.progressUI.scanSignal?.throwIfAborted();
      console.error(`XEN Stakes Scanner - Event-based scanning failed for ${addr} on ${currentChain}:`, error);
      return null; // Signal fallback needed
    }
  }

  // Core scan
  async function scan({ forceRescan = !!document.getElementById('forceRescan')?.checked } = {}){
    const addrs=(function(){const el=document.getElementById("ethAddress"); const raw=(el&&el.value)||localStorage.getItem("ethAddress")||""; const text=window.normalizeMultiLineValue?window.normalizeMultiLineValue(raw,"address"):raw.replace(/[;,]+/g,"\n"); if(el)el.value=text; const arr=(window.splitMultiLineValue?window.splitMultiLineValue(text,"address"):text.split(/\s+|\n+/).map(s=>s.trim()).filter(Boolean)).map(s=>s.toLowerCase()); const seen=new Set(); return arr.filter(a=>seen.has(a)?false:(seen.add(a),true));})();
    const apiKey=(document.getElementById("etherscanApiKey")?.value||"").trim();
    if(!addrs.length){alert("Add at least one address in Settings to scan Stakes.");return;}
    if(!apiKey){alert("An Etherscan Multichain API key is required to scan Stakes.");return;}

    const w3=newWeb3();
    const db=await openDB();
    const ui = window.progressUI;
    const etrEl=document.getElementById("etrText");
    ui?.show(true);
    ui?.setType('Stakes');

    // constants for APY calc (ABI moved to ./ABI/xen-ABI.js)
    const xenContractAddress = getXenContractAddress();
    const xen = new w3.eth.Contract(window.xenAbi, xenContractAddress);
    ui?.setStage('fetching', 'Reading stake contract settings');
    let genesisTs=window.chainManager?.getCurrentConfig()?.constants?.XEN_GENESIS_TIMESTAMP || 1665250163, SECONDS_IN_DAY=86400;
    try{ genesisTs=Number(await window.progressUI.withRpc(xen, () => xen.methods.genesisTs().call()))||genesisTs; }catch{}
    try{ SECONDS_IN_DAY=Number(await window.progressUI.withRpc(xen, () => xen.methods.SECONDS_IN_DAY().call()))||86400; }catch{}
    function apyAt(ts){ const START=20, END=2, STEP=90*SECONDS_IN_DAY; const dec=Math.floor(Math.max(0, ts-genesisTs)/STEP); const apy=START-dec; return apy<END?END:apy; }

    const topicStake    = w3.utils.sha3("Staked(address,uint256,uint256)");
    const topicWithdraw = w3.utils.sha3("Withdrawn(address,uint256,uint256)");

    const getChunkSize=(window.getChunkSize||(()=>50000)); let CHUNK_SIZE=Number(getChunkSize())||50000;
    if(!Number.isFinite(CHUNK_SIZE)) CHUNK_SIZE=50000; CHUNK_SIZE=Math.max(10000, Math.min(CHUNK_SIZE, 500000));

    window.__scanLastActivityTs=Date.now();
    const heartbeat = setInterval(() => {
      const seconds = Math.floor((Date.now() - window.__scanLastActivityTs) / 1000);
      if (!etrEl || window.__wenxenScanCancelRequested) return;
      if (seconds >= 3) etrEl.textContent = `${seconds}s since last reply`;
      else if (etrEl.textContent.endsWith('since last reply')) etrEl.textContent = '';
    }, 1000);

    try{
      for(let a=0; a<addrs.length; a++){
        ui.scanSignal?.throwIfAborted();
        const addr=cleanHexAddr(addrs[a]);
        try{
          ui?.setAddress(a + 1, addrs.length, addr);

          try {
            debugLog('XEN Stakes Scanner - Calling unified event-based scanner...');
            const eventStakes = await scanStakesEventBased(db, addr, apiKey, forceRescan);
            if (eventStakes !== null) {
              ui?.setSource();
              ui?.setStage('processing', 'Saving stake records', null, null, `${eventStakes.length.toLocaleString()} stakes`);

              // Process and save the event-based stakes (they're already in the right format)
              for (const stake of eventStakes) {
                await saveRow(db, stake);
              }

              ui?.setStage('complete', 'Stake address scan complete');
              // Clear progress on successful completion
              await clearProcessProgress(db, addr);
              continue; // Skip old scanning logic for this address
            }
          } catch (eventScanError) { ui.scanSignal?.throwIfAborted(); }

          // Fallback to old block-based scanning if event-based fails
          ui?.setStage('retrying', 'Switching to block-by-block scan');
          const latestBlock=await window.progressUI.withRpc(w3, () => w3.eth.getBlockNumber());

          if (forceRescan) {
            await clearScanState(db, addr);
            await clearProcessProgress(db, addr);
          }
          const st=await getScanState(db, addr);

          // Use safety buffer approach: always rescan from before last transaction
          const SAFETY_BUFFER_BLOCKS = 100; // Larger buffer for block-based scanning
          const lastTransactionBlock = st?.lastTransactionBlock || 0;
          const lastScannedBlock = st?.lastScannedBlock || 0;

          const safeStartBlock = lastTransactionBlock > 0
            ? Math.max(lastTransactionBlock - SAFETY_BUFFER_BLOCKS, getMinContractBlock())
            : Math.max(getMinContractBlock(), lastScannedBlock + 1 - SCAN_BACKTRACK_BLOCKS);

          const resumeFrom = safeStartBlock;

          const totalBlocks=Math.max(0, latestBlock - resumeFrom + 1);
          const totalChunks=Math.max(1, Math.ceil(totalBlocks/CHUNK_SIZE));
          let chunksDone=0, lastUiUpdate=0; const startedAt=Date.now();

          let stakesCache=await getByOwner(db, addr);
          const refreshStakesCache=async()=>{ stakesCache=await getByOwner(db, addr); };

          for(let startBlock=resumeFrom; startBlock<=latestBlock; startBlock+=CHUNK_SIZE){
            const endBlock=Math.min(startBlock+CHUNK_SIZE-1, latestBlock);
            const topic1=padTopicAddress(addr);
            const sinkStake=[], sinkWd=[];

            // Fetch stake events first
            ui?.setSource('Explorer', 'Etherscan');
            ui?.setStage('fetching', 'Fetching stake logs', chunksDone, totalChunks, `Blocks ${startBlock}–${endBlock}`);
            await fetchLogsSplit(apiKey, {fromBlock:String(startBlock), toBlock:String(endBlock), address:xenContractAddress, topic0:topicStake, topic1:topic1}, sinkStake);
            window.__scanLastActivityTs = Date.now();
            
            // Small delay between different event types to avoid rate limits
            await new Promise(r => setTimeout(r, 100));
            
            // Then fetch withdraw events
            await fetchLogsSplit(apiKey, {fromBlock:String(startBlock), toBlock:String(endBlock), address:xenContractAddress, topic0:topicWithdraw, topic1:topic1}, sinkWd);
            window.__scanLastActivityTs = Date.now();
            ui?.setSource();

            const items=[]; for(const ev of sinkStake) items.push({kind:"stake", ev}); for(const ev of sinkWd) items.push({kind:"withdraw", ev});
            items.sort((a,b)=>{ const ba=Number(BigInt(a.ev.blockNumber)), bb=Number(BigInt(b.ev.blockNumber)); if(ba!==bb) return ba-bb; const la=Number(BigInt(a.ev.logIndex||"0x0")), lb=Number(BigInt(b.ev.logIndex||"0x0")); return la-lb; });

            // Track the highest block that actually contains transactions
            let lastBlockWithTransactions = 0;

            if(items.length){
              ui?.setStage('processing', 'Processing stake logs', chunksDone, totalChunks, `${items.length.toLocaleString()} logs in this block range`);
              // Get process progress for crash recovery
              let processProgress = await getProcessProgress(db, addr);
              let startFromIndex = 0;
              let totalProcessedSoFar = 0;

              if (processProgress && !forceRescan) {
                // Find where to resume in this chunk based on last processed hash
                const lastHash = processProgress.lastProcessedHash;
                if (lastHash) {
                  const resumeIndex = items.findIndex(item => item.ev.transactionHash === lastHash);
                  if (resumeIndex !== -1) {
                    startFromIndex = resumeIndex + 1; // Start after the last processed transaction
                    totalProcessedSoFar = processProgress.totalProcessed || 0;
                    debugLog(`[XEN] Resuming from transaction ${startFromIndex}/${items.length} in chunk (hash: ${lastHash.slice(0,10)}...)`);
                  }
                }
              }

              for(let i=startFromIndex;i<items.length;i++){
                ui.scanSignal?.throwIfAborted();
                const it=items[i], ev=it.ev;
                const hash=ev.transactionHash;
                const bnum=Number(BigInt(ev.blockNumber));
                const tsHex=ev.timeStamp;

                // Track the highest block number that contains transactions
                lastBlockWithTransactions = Math.max(lastBlockWithTransactions, bnum);
                const tsSec = tsHex ? Number(BigInt(tsHex)) : await (async () => {
                  try {
                    const block = await window.progressUI.withRpc(w3, () => w3.eth.getBlock(bnum));
                    return Number(block?.timestamp || 0);
                  } catch {
                    return 0;
                  }
                })();

                if (it.kind==="stake"){
                  let amountWei=0n, termDays=0;
                  try{
                    const dataHex = ev.data || "0x";
                    const decoded = w3.eth.abi.decodeParameters(["uint256","uint256"], dataHex);
                    amountWei = BigInt(decoded[0].toString());
                    termDays  = Number(decoded[1]) || 0;
                  } catch{}

                  // ✅ FIX: Define a unique 'id' for the stake record.
                  const id = `${addr}-${hash}`;

                  const TOK = 10n ** 18n;
                  const amountTokens = (amountWei >= 0n) ? (amountWei / TOK) : 0n;
                  const maturityTs = tsSec + termDays * 86400;
                  const apy = apyAt(tsSec);
                  const _status = maturityTs <= Math.floor(Date.now() / 1000) ? "Claimable" : "Maturing";

                  // Format dates using Luxon like other scanners for consistency
                  let Maturity_Date_Fmt = "", maturityDateOnly = "";
                  try {
                    if (typeof window.luxon !== "undefined" && window.luxon.DateTime) {
                      const dt = window.luxon.DateTime.fromSeconds(maturityTs);
                      Maturity_Date_Fmt = dt.toFormat("yyyy LLL dd, hh:mm a");
                      maturityDateOnly = dt.toFormat("yyyy-MM-dd");
                    } else {
                      // Fallback if Luxon not available
                      Maturity_Date_Fmt = fmtLocalDateTime(maturityTs);
                      maturityDateOnly = dayKeyLocal(maturityTs);
                    }
                  } catch (e) {
                    console.warn(`XEN Stakes Scanner - Date formatting error:`, e);
                    Maturity_Date_Fmt = fmtLocalDateTime(maturityTs);
                    maturityDateOnly = dayKeyLocal(maturityTs);
                  }

                  const row = {
                    id, // Now defined
                    owner: addr,
                    amount: amountTokens.toString(),
                    amountWei: amountWei.toString(),
                    term: termDays,
                    apy,
                    startTs: tsSec, // ✅ FIX: Use tsSec
                    maturityTs,
                    Maturity_Date_Fmt,
                    maturityDateOnly,
                    SourceType: "Stake",
                    status: _status,
                    Status: _status,
                    actions: [{ type: "stake", hash, timeStamp: tsSec }], // ✅ FIX: Use tsSec
                  };

                  await saveRow(db, row);
                  stakesCache.push(row);
                  // Save progress after each transaction for crash recovery
                  await saveProcessProgress(db, addr, chunksDone, i + 1, totalProcessedSoFar + i + 1, hash);
                } else {
                  const latestOpen = stakesCache.slice().sort((a,b)=>(b.startTs||0)-(a.startTs||0))
                    .find(r => !(Array.isArray(r.actions)&&r.actions.some(x=>x.type==="withdraw")));
                  if (latestOpen){
                    // ✅ FIX: Use the correct 'tsSec' variable.
                    const withdrawTs = tsSec;
                    const matured = (Number(latestOpen.maturityTs) || 0) < withdrawTs;
                    const newStatus = matured ? "Claimed" : "Ended Early";

                    // update both keys so all UI paths see it
                    latestOpen.status = newStatus;   // original
                    latestOpen.Status = newStatus;   // TitleCase mirror

                    latestOpen.actions = Array.isArray(latestOpen.actions)
                      ? latestOpen.actions
                      : [];
                    if (!latestOpen.actions.some((a) => a.hash === hash)) {
                      latestOpen.actions.push({
                        type: "withdraw",
                        hash,
                        timeStamp: withdrawTs,
                      });
                    }
                    await saveRow(db, latestOpen);
                    // Save progress after each transaction for crash recovery
                    await saveProcessProgress(db, addr, chunksDone, i + 1, totalProcessedSoFar + i + 1, hash);
                    if (i%10===0) await refreshStakesCache();
                  } else {
                    await refreshStakesCache();
                    // Save progress even when no matching stake found
                    await saveProcessProgress(db, addr, chunksDone, i + 1, totalProcessedSoFar + i + 1, hash);
                  }
                }
              }
            }

            // Always update progress, but track last transaction block separately for safety buffer
            await putScanStateWithTransactions(db, addr, endBlock, lastBlockWithTransactions);

            if (lastBlockWithTransactions > 0) {
              debugLog(`[XEN] Processed ${items.length} transactions, highest block: ${lastBlockWithTransactions}`);
            } else {
              debugLog(`[XEN] No transactions found in blocks ${startBlock}-${endBlock}`);
            }
            chunksDone++; window.__scanLastActivityTs=Date.now();
            ui?.setStage('processing', 'Processing stake logs', chunksDone, totalChunks,
              `${items.length.toLocaleString()} logs in this block range`);
            const now=Date.now();
            if (now-lastUiUpdate>300){
              const elapsed=(now-startedAt)/1000, rate=chunksDone/Math.max(1,elapsed);
              const remainingChunks=Math.max(0,totalChunks-chunksDone);
              const remainingSec= rate>0 ? remainingChunks/rate : 0;
              if (etrEl) {
                if (isFinite(remainingSec)) {
                  const totalSecs = Math.round(remainingSec);
                  if (totalSecs < 60) {
                    etrEl.textContent = `ETA: ${totalSecs}s`;
                  } else {
                    const mins = Math.floor(totalSecs / 60);
                    const secs = totalSecs % 60;
                    etrEl.textContent = `ETA: ${mins}m ${secs}s`;
                  }
                } else {
                  etrEl.textContent = "";
                }
              }
              lastUiUpdate=now;
            }
          }

          // Clear process progress on successful completion of address scanning
          await clearProcessProgress(db, addr);
          debugLog(`[XEN] Chunk-based scan completed successfully for ${addr} - cleared process progress`);
        } catch(err){
          if (ui.scanSignal?.aborted) return;
          console.error("[XenStake] Scan failed for", addr, err);
          ui?.setStage('paused', 'Could not scan address');
          rotateRpc(w3);
        }
      }
    } finally { clearInterval(heartbeat); }

    ui?.setSource();
    ui?.setStage('complete', 'Stake scan finished');
    if (!window.__scanUnifiedActive) setTimeout(() => ui?.show(false), 1200);
  }

// Helper to get ALL records from a store, not just by owner index
  async function getAllFromStore(db, storeName) {
    try {
      if (!db.objectStoreNames.contains(storeName)) {
        console.error(`[XenStake] Store '${storeName}' not found in database. Available stores:`, Array.from(db.objectStoreNames));
        return [];
      }

      const out = [];
      let range = null;
      const batchSize = 500;

      while (true) {
        const { rows, keys } = await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, "readonly");
          const store = tx.objectStore(storeName);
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
    } catch (e) {
      console.error(`[XenStake] Error accessing store '${storeName}':`, e);
      return [];
    }
  }

  // ✅ FIX: The getAll function now correctly fetches and returns all records.
  window.xenStake = {
    get CONTRACT_ADDRESS() { return getXenContractAddress(); },
    openDB,
    getAll: (db) => getAllFromStore(db, STORE), // Use the new helper to get everything
    scan
  };
})();
