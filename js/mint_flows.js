// Minimal minting for Cointool: VMUs, Term, live gas, single tx per click.
// Depends on globals from main_app.js & cointool-ABI.js: web3, web3Wallet, connectedAccount,
// COINTOOL_MAIN, cointoolAbi.

// Get chain-specific values from chainManager
const getXenAddress = () => window.chainManager?.getContractAddress('XEN_CRYPTO') || '0x06450dEe7FD2Fb8E39061434BAbCFC05599a6Fb8';
const getDefaultRPC = () => window.chainManager?.getCurrentConfig()?.rpcUrls?.default || 'https://ethereum-rpc.publicnode.com';
const getChainStorageKey = (baseKey) => window.chainManager?.getStorageKey?.(baseKey) || `ETHEREUM_${baseKey}`;
const XEN_WEI = 1000000000000000000n;
const XEN_APY_START = 20;
const XEN_APY_END = 2;
const XEN_APY_DAYS_STEP = 90;
const XEN_SECONDS_IN_DAY = 86400;
const COINTOOL_MINT_MAX_VMU = 128;

// fmtTs function now provided by js/utils/dateUtils.js module

// formatTermDate function now provided by js/utils/dateUtils.js module
function updateTermPreview() {
  const termDays = Math.min(999, Math.max(1, parseInt(document.getElementById('mintTermDays').value || '1', 10)));
  const el = document.getElementById('termDatePreview');
  if (el) el.textContent = formatTermDate(termDays);
  try {
    // Make mintTermDays chain-specific
    localStorage.setItem(getChainStorageKey('mintTermDays'), String(termDays));
  } catch {}
}

function updateStakeTermPreview() {
  const termDays = Math.min(1000, Math.max(1, parseInt(document.getElementById('stakeTermDays').value || '1', 10)));
  const el = document.getElementById('stakeDatePreview');
  if (el) el.textContent = formatTermDate(termDays);
  updateStakeCalculator();
}

function updateStakeXenftTermPreview() {
  const termDays = Math.min(1000, Math.max(1, parseInt(document.getElementById('stakeXenftTermDays').value || '1', 10)));
  const el = document.getElementById('stakeXenftDatePreview');
  if (el) el.textContent = formatTermDate(termDays);
  updateStakeCalculator();
}

// Stake XENFT helper functions
window._stakeXenftBalanceWei = null;

function isWalletReadyForAction() {
  return !!(window.web3Wallet && window.connectedAccount);
}

function updateMintStartEnabled() {
  const btn = document.getElementById('startMintBtn');
  if (btn) btn.disabled = !canSubmitAction('mint');
}

function updateWalletActionState() {
  updateMintStartEnabled();
  updateStakeStartEnabled();
  updateStakeXenftStartEnabled();
  if (typeof refreshMintReadiness === 'function') refreshMintReadiness().catch(() => {});
}

function prefillStakeXenftAmountFromBalance(force = false) {
  return loadStakeBalance('stake-xenft', force);
}

function updateStakeXenftStartEnabled() {
  document.getElementById('startStakeXenftBtn').disabled = !canSubmitAction('stake-xenft');
  updateStakeCalculator();
}

// formatShortNumber function now provided by js/utils/stringUtils.js module

// Fetch current max term (days) from XEN and update preview (no wallet required)
async function setMaxTermFromXEN(){
  const initial = document.getElementById("mintTermDays").value;
  const chain = getStakeCalculatorChainConfig()?.id;
  try{
    let provider = null;
    // Prefer user RPC if present; fall back to default public mainnet RPC
    try {
      const rpcFromDom = (document.getElementById('customRPC')?.value || '').trim();
      // Get chain-specific RPC
      let rpcFromLs = '';
      if (window.chainManager) {
        const rpcs = window.chainManager.getRPCEndpoints();
        rpcFromLs = rpcs.join('\n');
      } else {
        rpcFromLs = (localStorage.getItem(getChainStorageKey('customRPC')) || '').trim();
      }
      const rpcList = (rpcFromDom || rpcFromLs || getDefaultRPC())
        .split(/\r?\n+/)
        .map(s => s.trim())
        .filter(Boolean);
      provider = new Web3(rpcList[0]);
    } catch (_) {
      provider = new Web3(getDefaultRPC());
    }

    // Get chain-specific XEN contract address
    const xenAddress = window.chainManager?.getContractAddress('XEN_CRYPTO') || getXenAddress();
    const xen = new provider.eth.Contract(window.xenAbi, xenAddress);
    const secs = await xen.methods.getCurrentMaxTerm().call();
    const days = Math.max(1, Math.min(999, Math.floor(Number(secs)/86400)));
    if (chain !== getStakeCalculatorChainConfig()?.id || mintWorkspaceState.busy || mintWorkspaceState.reviewing) return;
    mintWorkspaceState.maxMintTerm = days;
    document.getElementById('mintTermDays').max = String(days);
    const field = document.getElementById('mintTermDays');
    if (field.value === initial) field.value = String(days);
    if (getMintWorkspaceMode() === 'mint') invalidateMintWorkspaceEstimate();
    updateTermPreview();
  }catch(e){
    console.warn('Failed to fetch max term from XEN (network/RPC issue?)', e);
  }
}

// Read shared form (platform + common + XENFT options)
function readMintForm(){
  const platform  = (document.getElementById('mintPlatform')?.value || 'cointool'); // cointool | xenft
  const vmu       = Math.max(1, parseInt(document.getElementById('mintVmus').value || '1', 10));
  const termDays  = Math.min(999, Math.max(1, parseInt(document.getElementById('mintTermDays').value || '1', 10)));
  const xenftKind = (document.getElementById('xenftKind')?.value || 'regular');     // regular | apex
  const burnRaw   = String(document.getElementById('xenftBurn')?.value || '').trim(); // XEN tokens to burn
  return { platform, vmu, termDays, xenftKind, burnRaw };
}


// Build data hex (Python parity) with term injected
function buildCointoolDataHex(termDays){
  // Get chain-specific XEN address
  const xenAddress = window.chainManager?.getContractAddress('XEN_CRYPTO') || XEN_MAIN;
  const xenNo = xenAddress.toLowerCase().replace('0x', '');
  
  const term3 = Number(termDays).toString(16).toLowerCase().padStart(3, '0');
  const term4 = term3.padStart(4, '0');
  const base =
    "0x" +
    "59635f6f" + // selector
    "000000000000000000000000" + xenNo + // XEN address (chain-specific)
    "0000000000000000000000000000000000000000000000000000000000000040" +
    "0000000000000000000000000000000000000000000000000000000000000024" +
    "9ff054df" + // inner selector
    "00000000000000000000000000000000000000000000000000000000" +
    "0000XXXX" + // ← term placeholder
    "00000000000000000000000000000000000000000000000000000000";
  return base.replace('XXXX', term4);
}


// === XENFT support ===
const APEX_PRESETS = {
  rare: 500000000,
  epic: 1000000000,
  legendary: 2500000000,
  exotic: 5000000000,
  xunicorn: 10000000000,
};


// Ethereum default XENFT address (will be overridden by chainManager for other chains)
const XENFT_TORRENT = '0x0a252663DBCc0b073063D6420a40319e438Cfa59';

function presetBurnForSelection(){
  const kind = (document.getElementById('xenftKind')?.value || 'regular');
  const burnEl = document.getElementById('xenftBurn');
  if (!burnEl) return;

  if (kind === 'apex') {
    const tier = (document.getElementById('apexTier')?.value || 'rare');
    const custom = tier === 'custom';
    document.getElementById('xenftBurnWrap').style.display = custom ? 'flex' : 'none';
    if (!custom) burnEl.value = String(APEX_PRESETS[tier]);
  }

  const hr = document.getElementById('xenftBurnHuman');
  if (hr) hr.textContent = formatShortNumber(burnEl.value);
}

// --- Stake helpers: balance + percent shortcuts ---
window._stakeXenBalanceWei = null;

async function fetchXenBalanceWei(){
  if (!window.connectedAccount) return null;
  try {
    const acct = window.connectedAccount;
    console.debug('[STAKE] Fetching XEN balance for', acct);

    let provider = null;
    const currentChainId = window.chainManager?.getCurrentConfig()?.id || 1;
    
    if (window.web3Wallet) {
      try {
        const cid = await window.web3Wallet.eth.getChainId();
        // Use wallet if on the same chain as selected in app
        if (Number(cid) === currentChainId) {
          provider = window.web3Wallet;
        }
      } catch (_) {}
    }
    
    if (!provider) {
      // Fallback to chain-specific RPC
      const rpcList = window.chainManager?.getRPCEndpoints() || [getDefaultRPC()];
      provider = new Web3(rpcList[0]);
    }

    // Get chain-specific XEN contract address
    const xenAddress = window.chainManager?.getContractAddress('XEN_CRYPTO') || getXenAddress();
    const token = new provider.eth.Contract(window.xenAbi, xenAddress);
    const bal = await token.methods.balanceOf(acct).call();
    console.debug('[STAKE] XEN balance (wei):', bal);
    return bal; // wei string
  } catch (e) {
    console.warn('[STAKE] Failed to fetch XEN balance:', e?.message || e);
    return null;
  }
}

function updateStakeStartEnabled() {
  document.getElementById('startStakeBtn').disabled = !canSubmitAction('stake');
  updateStakeCalculator();
}

function prefillStakeAmountFromBalance(force = false) {
  return loadStakeBalance('stake', force);
}

const balanceRequests = new Map();

async function loadStakeBalance(mode, force) {
  const nft = mode === 'stake-xenft';
  const prefix = nft ? 'stakeXenft' : 'stake';
  const field = document.getElementById(prefix + 'Amount');
  const shortcuts = document.getElementById(prefix + 'PercentOptions');
  const cacheKey = nft ? '_stakeXenftBalanceWei' : '_stakeXenBalanceWei';
  const account = window.connectedAccount;
  const chain = getStakeCalculatorChainConfig()?.id;
  const request = Symbol();
  balanceRequests.set(mode, request);
  if (!isWalletReadyForAction()) {
    shortcuts.style.display = 'none';
    window[cacheKey] = null;
    return;
  }
  const original = field.value;
  const balance = await fetchXenBalanceWei();
  if (balanceRequests.get(mode) !== request || account !== window.connectedAccount ||
      chain !== getStakeCalculatorChainConfig()?.id || mintWorkspaceState.busy) return;
  window[cacheKey] = balance;
  shortcuts.style.display = balance && BigInt(balance) > 0n ? 'flex' : 'none';
  if (balance == null) {
    if (force) window.showToast?.('Could not read your XEN balance. Try again.', 'error');
  } else if (force && original === field.value) {
    field.value = (BigInt(balance) / XEN_WEI).toString();
  }
  if (mode === getMintWorkspaceMode()) invalidateMintWorkspaceEstimate();
}

function attachStakePercentHandlers() {
  for (const prefix of ['stake', 'stakeXenft']) {
    document.getElementById(prefix + 'PercentOptions').addEventListener('click', event => {
      const percent = event.target.closest('[data-pct]')?.dataset.pct;
      const balance = prefix === 'stake' ? window._stakeXenBalanceWei : window._stakeXenftBalanceWei;
      if (!percent || !balance) return;
      const amount = document.getElementById(prefix + 'Amount');
      amount.value = (BigInt(balance) * BigInt(percent) / (100n * XEN_WEI)).toString();
      amount.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
}

function parseXenAmountToWei(value) {
  const clean = String(value || '').replace(/,/g, '').trim();
  if (!clean || clean === '.' || !/^\d*(?:\.\d*)?$/.test(clean)) return null;
  const parts = clean.split('.');
  if (parts[1]?.length > 18) return null;
  const whole = parts[0] || '0';
  const frac = (parts[1] || '').slice(0, 18).padEnd(18, '0');
  try {
    return BigInt(whole) * XEN_WEI + BigInt(frac || '0');
  } catch (_) {
    return null;
  }
}

function groupDigits(value) {
  return String(value || '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function formatXenWei(wei, maxDecimals = 0) {
  if (wei == null) return '0';
  let amount = BigInt(wei);
  const sign = amount < 0n ? '-' : '';
  if (amount < 0n) amount = -amount;
  const whole = amount / XEN_WEI;
  const frac = amount % XEN_WEI;
  if (maxDecimals <= 0) return sign + groupDigits(whole.toString());
  const fracText = frac.toString().padStart(18, '0').slice(0, maxDecimals).replace(/0+$/, '');
  return sign + groupDigits(whole.toString()) + (fracText ? `.${fracText}` : '');
}

function weiToDisplayNumber(wei) {
  if (wei == null) return 0;
  const amount = BigInt(wei);
  const sign = amount < 0n ? -1 : 1;
  const abs = amount < 0n ? -amount : amount;
  return sign * (Number(abs / XEN_WEI) + Number(abs % XEN_WEI) / 1e18);
}

function formatStakeUsd(wei) {
  const price = getStakeCalculatorXenPrice();
  if (!price) return 'Price unavailable';
  const amount = weiToDisplayNumber(wei);
  if (!Number.isFinite(amount)) return 'Price unavailable';
  if (typeof window.formatUSD === 'function') return window.formatUSD(amount * price);
  return (amount * price).toLocaleString(undefined, { style: 'currency', currency: 'USD' });
}

function getStakeCalculatorXenPrice() {
  try {
    if (typeof xenUsdPrice === 'number' && xenUsdPrice > 0) return xenUsdPrice;
  } catch (_) {}
  if (typeof window.xenUsdPrice === 'number' && window.xenUsdPrice > 0) return window.xenUsdPrice;
  const chain = window.chainManager?.getCurrentChain?.() || 'ETHEREUM';
  const candidates = [`${chain}_xenPrice`, `${chain}_xenUsdPrice`];
  for (const key of candidates) {
    const value = Number(localStorage.getItem(key));
    if (Number.isFinite(value) && value > 0) return value;
  }
  return null;
}

function getStakeCalculatorChainConfig() {
  return window.chainManager?.getCurrentConfig?.() || null;
}

function getStakeCalculatorGenesisTs() {
  const config = getStakeCalculatorChainConfig();
  const configured = Number(config?.constants?.XEN_GENESIS_TIMESTAMP || 0);
  return Number.isFinite(configured) && configured > 0 ? configured : 1665250163;
}

function calculateXenStakeApy(nowSec = Math.floor(Date.now() / 1000)) {
  const genesisTs = getStakeCalculatorGenesisTs();
  const elapsed = Math.max(0, nowSec - genesisTs);
  const stepSec = XEN_APY_DAYS_STEP * XEN_SECONDS_IN_DAY;
  const decrease = Math.floor(elapsed / stepSec);
  const apy = Math.max(XEN_APY_END, XEN_APY_START - decrease);
  const nextDropTs = apy <= XEN_APY_END ? null : genesisTs + (decrease + 1) * stepSec;
  return { apy, genesisTs, nextDropTs };
}

function calculateXenStakeRewardWei(amountWei, apy, termDays) {
  return xenRewards.stakeYield(amountWei, apy, termDays);
}

function formatStakeCalculatorDate(date) {
  return date.toLocaleDateString('en-US', {
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric'
  });
}

function formatStakeCalculatorTs(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return '-';
  return formatStakeCalculatorDate(new Date(ts * 1000));
}

function getStakeCalculatorMode() {
  const action = document.getElementById('mintAction')?.value || 'mint';
  if (action !== 'stake' && action !== 'stake-xenft') return null;
  return action;
}

function getStakeCalculatorInputs(mode) {
  const amountId = mode === 'stake-xenft' ? 'stakeXenftAmount' : 'stakeAmount';
  const termId = mode === 'stake-xenft' ? 'stakeXenftTermDays' : 'stakeTermDays';
  const amountRaw = document.getElementById(amountId)?.value || '';
  const termDays = Number(document.getElementById(termId)?.value || 0);
  return {
    amountRaw,
    amountWei: parseXenAmountToWei(amountRaw) || 0n,
    termDays
  };
}

function updateStakeCalculator() {
  const calc = document.getElementById('stakeCalculator');
  const mode = getStakeCalculatorMode();
  if (!calc || !mode) {
    if (calc) calc.style.display = 'none';
    return;
  }

  const { amountWei, termDays } = getStakeCalculatorInputs(mode);
  const { apy, nextDropTs } = calculateXenStakeApy();
  const rewardWei = calculateXenStakeRewardWei(amountWei, apy, termDays);

  const roiHundredths = amountWei > 0n ? ((rewardWei * 10000n) + (amountWei / 2n)) / amountWei : 0n;
  const roi = (Number(roiHundredths) / 100).toFixed(2) + '%';

  const setText = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
  };

  calc.style.display = 'block';
  const valid = getMintWorkspaceValidation(mode).valid;
  setText('stakeCalcYieldValue', valid ? formatStakeUsd(rewardWei) : '—');
  setText('stakeCalcRoi', valid ? roi : '—');
  setText('stakeCalcApy', `${apy}%`);

  setText('stakeCalcApyDrop', nextDropTs ? 'Next APY change on ' + formatStakeCalculatorTs(nextDropTs) : 'Minimum APY reached.');
}


const mintWorkspaceState = {
  busy: false,
  walletChainId: null,
  estimateTimer: null,
  estimateGeneration: 0,
  lastEstimate: null,
  reviewing: false,
  maxMintTerm: 999,
  insufficientGas: false,
  estimateStatus: 'idle',
  estimateChainId: null,
  walletAccount: ''
};

function getMintWorkspaceMode() {
  return document.getElementById('mintAction')?.value || 'mint';
}

function getMintWorkspaceValidation(mode = getMintWorkspaceMode()) {
  const errors = [];
  if (mode === 'mint') {
    const vmuRaw = String(document.getElementById('mintVmus')?.value || '').trim();
    const termRaw = String(document.getElementById('mintTermDays')?.value || '').trim();
    const vmu = Number(vmuRaw);
    const term = Number(termRaw);
    const platform = document.getElementById('mintPlatform')?.value || 'cointool';
    const kind = document.getElementById('xenftKind')?.value || 'regular';
    if (!/^\d+$/.test(vmuRaw) || !Number.isSafeInteger(vmu) || vmu < 1) errors.push('Enter a whole-number VMU count of at least 1.');
    if (platform === 'cointool' && vmu > COINTOOL_MINT_MAX_VMU) errors.push(`Cointool can mint at most ${COINTOOL_MINT_MAX_VMU} VMUs in one transaction.`);
    if (!/^\d+$/.test(termRaw) || term < 1 || term > mintWorkspaceState.maxMintTerm) errors.push(`Mint term must be a whole number from 1 to ${mintWorkspaceState.maxMintTerm} days.`);
    if (platform === 'xenft' && kind === 'apex') {
      if (vmu < 100) errors.push('APEX requires at least 100 VMUs.');
      const burnWei = parseXenAmountToWei(document.getElementById('xenftBurn')?.value || '');
      if (!burnWei || burnWei <= 0n) errors.push('Select a positive APEX XEN burn amount.');
    }
  } else {
    const amountId = mode === 'stake-xenft' ? 'stakeXenftAmount' : 'stakeAmount';
    const termId = mode === 'stake-xenft' ? 'stakeXenftTermDays' : 'stakeTermDays';
    const amountRaw = String(document.getElementById(amountId)?.value || '').trim();
    const amountWei = parseXenAmountToWei(amountRaw);
    const termRaw = String(document.getElementById(termId)?.value || '').trim();
    const term = Number(termRaw);
    if (!amountWei || amountWei <= 0n || !/^\d+$/.test(amountRaw)) errors.push('Enter a positive whole number of XEN.');
    if (!/^\d+$/.test(termRaw) || term < 1 || term > 1000) errors.push('Stake term must be a whole number from 1 to 1,000 days.');
    const knownBalance = mode === 'stake-xenft' ? window._stakeXenftBalanceWei : window._stakeXenBalanceWei;
    if (amountWei && knownBalance != null) {
      try { if (amountWei > BigInt(knownBalance)) errors.push('The amount exceeds your available XEN balance.'); } catch (_) {}
    }
  }
  return { valid: errors.length === 0, errors };
}

function getMintWorkspaceSummary(mode = getMintWorkspaceMode()) {
  const config = getStakeCalculatorChainConfig();
  const network = config?.name || 'Selected network';
  if (mode === 'mint') {
    const platform = document.getElementById('mintPlatform')?.value || 'cointool';
    const kind = document.getElementById('xenftKind')?.value || 'regular';
    const vmu = Math.max(0, Number(document.getElementById('mintVmus')?.value) || 0);
    const term = Math.max(0, Number(document.getElementById('mintTermDays')?.value) || 0);
    const isApex = platform === 'xenft' && kind === 'apex';
    const burn = parseXenAmountToWei(document.getElementById('xenftBurn')?.value) || 0n;
    return {
      mode,
      title: isApex ? 'APEX Torrent XENFT mint' : platform === 'xenft' ? 'Torrent XENFT mint' : 'Cointool VMU mint',
      outcome: `${vmu || 0} ${platform === 'xenft' ? (isApex ? 'APEX XENFT VMU' : 'Torrent XENFT VMU') : 'Cointool VMU'}${vmu === 1 ? '' : 's'}`,
      kicker: 'Mint position',
      maturity: term ? formatTermDate(term) : '-',
      amountLabel: isApex ? 'Permanent XEN burn' : 'Commitment',
      amount: isApex ? `${formatXenWei(burn, 18)} XEN` : 'No XEN required',
      requiresAllowance: isApex,
      warning: isApex ? 'The XEN burn is permanent and cannot be reversed.' : 'Contract transactions cannot be reversed after confirmation.',
      network, term
    };
  }

  const amountId = mode === 'stake-xenft' ? 'stakeXenftAmount' : 'stakeAmount';
  const termId = mode === 'stake-xenft' ? 'stakeXenftTermDays' : 'stakeTermDays';
  const amountRaw = document.getElementById(amountId)?.value || '0';
  const amountWei = parseXenAmountToWei(amountRaw) || 0n;
  const term = Math.max(0, Number(document.getElementById(termId)?.value) || 0);
  const { apy } = calculateXenStakeApy();
  const rewardWei = calculateXenStakeRewardWei(amountWei, apy, term);
  const isNft = mode === 'stake-xenft';
  return {
    mode,
    title: isNft ? 'Stake XENFT creation' : 'XEN stake',
    outcome: `${formatXenWei(amountWei + rewardWei, 0)} XEN at maturity`,
    kicker: isNft ? 'Transferable stake estimate' : 'Stake estimate',
    maturity: term ? formatTermDate(term) : '-',
    amountLabel: 'XEN locked',
    amount: `${formatXenWei(amountWei, 0)} XEN`,
    requiresAllowance: isNft,
    warning: `Your XEN will be committed for ${term || 0} day${term === 1 ? '' : 's'}. Review the maturity date before continuing.`,
    network, term,
    yield: `${formatXenWei(rewardWei, 0)} XEN in estimated yield`
  };
}

function setMintFieldValidity(id, invalid) {
  const el = document.getElementById(id);
  if (el) el.setAttribute('aria-invalid', invalid ? 'true' : 'false');
}

function renderMintWorkspace() {
  const mode = getMintWorkspaceMode();
  const summary = getMintWorkspaceSummary(mode);
  const validation = getMintWorkspaceValidation(mode);
  const setText = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
  setText('mintPreviewKicker', summary.kicker);
  setText('mintPreviewOutcome', summary.outcome);
  setText('mintPreviewSubline', summary.yield || (summary.term + ' days'));

  setText('mintPreviewMaturity', summary.maturity);
  setText('mintPreviewAmountLabel', summary.amountLabel);
  setText('mintPreviewAmount', summary.amount);
  const state = mintWorkspaceState;
  const estimate = state.lastEstimate;
  const approval = !!estimate?.approvalNeeded;
  const ready = isWalletReadyForAction() && state.walletChainId === Number(getStakeCalculatorChainConfig()?.id);
  const pending = validation.valid && ready && state.estimateStatus !== 'error';
  const applicable = summary.requiresAllowance;
  setText('mintPreviewSignatures', approval ? '2 transactions' : estimate || !applicable ? '1 transaction' : '1 or 2 transactions');
  setText('mintPreviewGasLabel', approval ? 'Approval fee' : 'Network fee');
  setText('mintPreviewGas', estimate?.fee || (state.estimateStatus === 'error' ? 'Unavailable' : pending ? 'Estimating…' : '—'));
  setText('mintPreviewApproval', !applicable ? 'Not required' : state.allowance || (pending ? 'Checking…' : 'Not checked'));
  document.getElementById('mintPreviewApproval').parentElement.hidden = !applicable;
  document.getElementById('mintFormTitle').textContent = mode === 'mint' ? 'Mint settings' : mode === 'stake' ? 'Stake settings' : 'Stake XENFT settings';
  document.getElementById('mintFormPanel').inert = state.busy;
  document.querySelector('.mint-action-chooser').inert = state.busy;
  if (!validation.valid) {
    setText('mintPreviewOutcome', mode === 'mint' ? 'Check mint settings' : 'Stake estimate');
    setText('mintPreviewSubline', summary.title);
    if (!applicable || mode !== 'mint') setText('mintPreviewAmount', '—');
    if (!Number.isInteger(summary.term) || summary.term < 1 || summary.term > 1000) setText('mintPreviewMaturity', '—');
  }

  document.querySelectorAll('[data-mint-action]').forEach(card => {
    const selected = card.dataset.mintAction === mode;
    card.classList.toggle('is-selected', selected);
    card.setAttribute('aria-checked', String(selected));
    card.tabIndex = selected ? 0 : -1;
  });
  const platform = document.getElementById('mintPlatform')?.value || 'cointool';
  const vmuInput = document.getElementById('mintVmus');
  const vmuHelp = document.getElementById('mintVmusHelp');
  if (vmuInput) {
    if (platform === 'cointool') vmuInput.max = String(COINTOOL_MINT_MAX_VMU);
    else vmuInput.removeAttribute('max');
  }
  if (vmuHelp) {
    const kind = document.getElementById('xenftKind')?.value || 'regular';
    vmuHelp.textContent = platform === 'cointool'
      ? `1–${COINTOOL_MINT_MAX_VMU} VMUs per mint`
      : kind === 'apex'
        ? 'Minimum 100 VMUs'
        : 'Minimum 1 VMU';
  }
  document.querySelectorAll('[data-mint-platform]').forEach(card => {
    const selected = card.dataset.mintPlatform === platform;
    card.classList.toggle('is-selected', selected);
    card.setAttribute('aria-checked', String(selected));
    card.tabIndex = selected ? 0 : -1;
  });

  const apex = platform === 'xenft' && document.getElementById('xenftKind').value === 'apex';
  const currentVmu = Number(document.getElementById('mintVmus')?.value);
  setMintFieldValidity('mintVmus', mode === 'mint' && (!/^\d+$/.test(String(document.getElementById('mintVmus')?.value || '')) || currentVmu < (apex ? 100 : 1) || (platform === 'cointool' && currentVmu > COINTOOL_MINT_MAX_VMU)));
  setMintFieldValidity('mintTermDays', mode === 'mint' && !(Number(document.getElementById('mintTermDays')?.value) >= 1 && Number(document.getElementById('mintTermDays')?.value) <= mintWorkspaceState.maxMintTerm));
  for (const prefix of ['stake', 'stakeXenft']) {
    const active = mode === (prefix === 'stake' ? 'stake' : 'stake-xenft');
    const amount = document.getElementById(prefix + 'Amount').value;
    const term = Number(document.getElementById(prefix + 'TermDays').value);
    setMintFieldValidity(prefix + 'Amount', active && !!amount && (!/^\d+$/.test(amount) || Number(amount) <= 0 || validation.errors.some(error => error.includes('balance'))));
    setMintFieldValidity(prefix + 'TermDays', active && (!Number.isInteger(term) || term < 1 || term > 1000));
  }

  const validationEl = document.getElementById('mintValidationSummary');
  let tone = 'neutral';
  let message = 'Estimating network fee…';
  if (!validation.valid) {
    message = validation.errors[0];
    tone = mode !== 'mint' && !getStakeCalculatorInputs(mode).amountRaw ? 'neutral' : 'error';
  } else if (!ready) {
    tone = 'warning';
    message = isWalletReadyForAction() ? `Switch your wallet to ${summary.network}.` : 'Connect a wallet to estimate fees.';
  } else if (state.insufficientGas) {
    tone = 'error';
    message = `Not enough ${getStakeCalculatorChainConfig().nativeCurrency.symbol} for the estimated fee.`;
  } else if (state.estimateStatus === 'error') {
    tone = 'error';
    message = state.error || 'Could not estimate fees. Try again.';
  } else if (approval) {
    tone = 'warning';
    message = 'Approve XEN first. The next fee is estimated after approval.';
  } else if (estimate) {
    tone = 'ready';
    message = 'Ready to review. Your wallet shows the final fee.';
  }
  validationEl.dataset.tone = tone;
  validationEl.textContent = message;
  const progress = document.getElementById('mintTransactionPanel');
  validationEl.hidden = state.busy || (!progress.hidden && tone === 'ready');
  const retryEstimate = document.getElementById('mintEstimateRetry');
  if (retryEstimate) retryEstimate.style.display = (state.estimateStatus === 'error' || state.insufficientGas) && validation.valid && ready ? 'inline-flex' : 'none';
  const buttonLabels = {
    mint: mintWorkspaceState.busy ? 'Transaction in progress…' : 'Review mint',
    stake: mintWorkspaceState.busy ? 'Transaction in progress…' : 'Review stake',
    'stake-xenft': mintWorkspaceState.busy ? 'Transaction in progress…' : 'Review Stake XENFT'
  };
  const activeButton = mode === 'mint' ? document.getElementById('startMintBtn') : mode === 'stake' ? document.getElementById('startStakeBtn') : document.getElementById('startStakeXenftBtn');
  if (activeButton) {
    activeButton.hidden = state.busy;
    activeButton.textContent = state.busy ? 'In progress…' : approval ? 'Review XEN approval' : buttonLabels[mode];
    activeButton.setAttribute('aria-busy', String(mintWorkspaceState.busy));
  }
  updateMintStartEnabled();
  updateStakeStartEnabled();
  updateStakeXenftStartEnabled();
  scheduleMintWorkspaceEstimate();
}

function invalidateMintWorkspaceEstimate() {
  clearTimeout(mintWorkspaceState.estimateTimer);
  mintWorkspaceState.estimateGeneration += 1;
  mintWorkspaceState.lastEstimate = null;
  mintWorkspaceState.estimateStatus = 'idle';
  mintWorkspaceState.allowance = '';
  mintWorkspaceState.estimateChainId = null;
  mintWorkspaceState.insufficientGas = false;
  renderMintWorkspace();
}

function canEstimateAction(mode) {
  const ready = isWalletReadyForAction() && mintWorkspaceState.walletChainId === Number(getStakeCalculatorChainConfig()?.id || 1);
  return !mintWorkspaceState.busy && ready && getMintWorkspaceValidation(mode).valid;
}

function canSubmitAction(mode) {
  const chainId = Number(getStakeCalculatorChainConfig()?.id || 1);
  return canEstimateAction(mode)
    && !mintWorkspaceState.insufficientGas
    && mintWorkspaceState.estimateStatus === 'success'
    && mintWorkspaceState.estimateChainId === chainId
    && mintWorkspaceState.lastEstimate?.mode === mode
    && mintWorkspaceState.lastEstimate.key === mintInputKey(mode);
}

async function refreshMintReadiness() {
  const config = getStakeCalculatorChainConfig();
  const expected = Number(config?.id || 1);
  const walletAccount = String(window.connectedAccount || '').toLowerCase();
  const request = Symbol();
  mintWorkspaceState.readinessRequest = request;
  let walletChainId = null;
  try { walletChainId = window.ethereum ? parseInt(await window.ethereum.request({ method: 'eth_chainId' }), 16) : null; } catch (_) {}
  if (mintWorkspaceState.readinessRequest !== request) return;
  const contextChanged = mintWorkspaceState.walletAccount !== walletAccount || mintWorkspaceState.appChain !== expected;
  if (contextChanged) {
    mintWorkspaceState.appChain = expected;
    window._stakeXenBalanceWei = null;
    window._stakeXenftBalanceWei = null;
    for (const prefix of ['stake', 'stakeXenft']) document.getElementById(prefix + 'PercentOptions').style.display = 'none';
    if (walletAccount && getStakeCalculatorMode()) loadStakeBalance(getStakeCalculatorMode(), false);
    if (!mintWorkspaceState.busy) document.getElementById('mintTransactionPanel').hidden = true;
  }
  if (contextChanged || mintWorkspaceState.walletChainId !== walletChainId) {
    clearTimeout(mintWorkspaceState.estimateTimer);
    mintWorkspaceState.estimateGeneration += 1;
    mintWorkspaceState.lastEstimate = null;
    mintWorkspaceState.estimateStatus = 'idle';
    mintWorkspaceState.allowance = '';
    mintWorkspaceState.estimateChainId = null;
    mintWorkspaceState.insufficientGas = false;
  }
  mintWorkspaceState.walletChainId = walletChainId;
  mintWorkspaceState.walletAccount = walletAccount;
  document.dispatchEvent(new Event('mintWalletChanged'));
  const connected = isWalletReadyForAction();
  const matched = connected && walletChainId === expected;
  const root = document.getElementById('mintReadiness');
  root?.classList.toggle('is-ready', matched);
  root?.classList.toggle('is-warning', connected && !matched);
  const setText = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
  setText('mintReadyAccount', connected ? `${window.connectedAccount.slice(0, 6)}…${window.connectedAccount.slice(-4)}` : 'Not connected');
  setText('mintReadyAppNetwork', config?.name || '-');
  const walletKey = walletChainId ? window.chainManager?.getChainById?.(walletChainId) : null;
  const walletName = walletKey || (walletChainId ? `Chain ${walletChainId}` : '-');
  setText('mintReadyWalletNetwork', walletName);
  setText('mintReadinessTitle', matched ? 'Wallet connected' : connected ? 'Network mismatch' : 'Connect your wallet');
  setText('mintReadinessDetail', matched ? `Your wallet is connected to ${config?.name}.` : connected ? `Switch your wallet to ${config?.name} before continuing.` : 'A wallet connection is required before submitting a transaction.');
  const action = document.getElementById('mintReadinessAction');
  if (action) {
    action.textContent = connected && !matched ? `Switch to ${config?.name}` : connected ? 'Wallet ready' : 'Connect wallet';
    action.hidden = matched;
    action.disabled = matched;
  }
  renderMintWorkspace();
}

async function switchMintWorkspaceNetwork() {
  if (!window.ethereum) { document.getElementById('mintValidationSummary').textContent = 'Open this page in a wallet browser or install a wallet extension.'; return; }
  if (!window.connectedAccount) {
    if (typeof connectWallet === 'function') await connectWallet();
    await refreshMintReadiness();
    return;
  }
  const id = Number(getStakeCalculatorChainConfig()?.id || 1);
  try { await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: `0x${id.toString(16)}` }] }); }
  catch (error) { if (typeof showToast === 'function') showToast(error?.message || 'Network switch failed.', 'error'); }
  await refreshMintReadiness();
}

const MINT_FEE_TTL = 30000;

function refreshExpiredFee() {
  const state = mintWorkspaceState;
  if (document.hidden || !document.getElementById('tab-mint').classList.contains('active') ||
      state.busy || state.reviewing || state.estimateStatus !== 'success') return;
  if (Date.now() - state.lastEstimate.updatedAt >= MINT_FEE_TTL) invalidateMintWorkspaceEstimate();
}

function scheduleMintWorkspaceEstimate() {
  if (!document.getElementById('tab-mint').classList.contains('active')) return;
  if (mintWorkspaceState.estimateStatus === 'pending') return;
  const mode = getMintWorkspaceMode();
  const chainId = Number(getStakeCalculatorChainConfig()?.id || 1);
  if (mintWorkspaceState.estimateStatus === 'success' && mintWorkspaceState.lastEstimate?.mode === mode && mintWorkspaceState.estimateChainId === chainId) return;
  if (mintWorkspaceState.estimateStatus === 'error') return;
  if (!canEstimateAction(mode)) return;
  const generation = ++mintWorkspaceState.estimateGeneration;
  mintWorkspaceState.insufficientGas = false;
  mintWorkspaceState.estimateStatus = 'pending';
  mintWorkspaceState.estimateTimer = setTimeout(() => estimateMintWorkspaceAction(mode, generation), 350);
}

function mintInputKey(mode) {
  const inputs = mode === 'mint' ? readMintForm() : getStakeCalculatorInputs(mode);
  return [mode, window.connectedAccount, getStakeCalculatorChainConfig()?.id,
    ...Object.values(inputs)].join('|');
}

// Prepare exactly one call. A missing allowance must be confirmed on chain
// before the wallet can simulate the action that spends it.
async function prepareMintCall(mode, wallet, account) {
  const address = key => {
    const value = window.chainManager.getContractAddress(key);
    if (!value) throw new Error('This contract is unavailable on the selected network.');
    return value;
  };
  const token = new wallet.eth.Contract(window.xenAbi, address('XEN_CRYPTO'));
  const form = mode === 'mint' ? readMintForm() : getStakeCalculatorInputs(mode);
  if (mode === 'mint' && form.platform === 'cointool') {
    const contract = new wallet.eth.Contract(cointoolAbi, address('COINTOOL'));
    return { method: contract.methods.t(form.vmu, buildCointoolDataHex(form.termDays), '0x01') };
  }
  if (mode === 'stake') {
    return { method: token.methods.stake(form.amountWei.toString(), form.termDays) };
  }
  const spender = address(mode === 'mint' ? 'XENFT_TORRENT' : 'XENFT_STAKE');
  const nft = new wallet.eth.Contract(mode === 'mint' ? window.xenftAbi : window.xenftStakeAbi, spender);
  if (mode === 'mint' && form.xenftKind !== 'apex') {
    return { method: nft.methods.bulkClaimRank(form.vmu, form.termDays) };
  }

  const required = mode === 'mint' ? parseXenAmountToWei(form.burnRaw) : form.amountWei;
  const [allowance, balance] = await Promise.all([
    token.methods.allowance(account, spender).call(),
    token.methods.balanceOf(account).call()
  ]);
  if (BigInt(balance) < required) throw new Error('The amount exceeds your available XEN balance.');
  const amount = required.toString();
  if (BigInt(allowance) < required) {
    return { method: token.methods.approve(spender, amount), approvalNeeded: true, spender, required };
  }
  const method = mode === 'mint'
    ? nft.methods.bulkClaimRankLimited(form.vmu, form.termDays, amount)
    : nft.methods.createStake(amount, form.termDays);
  return { method, spender };
}

async function estimateMintWorkspaceAction(mode, generation = ++mintWorkspaceState.estimateGeneration) {
  const state = mintWorkspaceState;
  const key = mintInputKey(mode);
  const wallet = window.web3Wallet;
  const account = window.connectedAccount;
  const config = getStakeCalculatorChainConfig();
  const current = () => state.estimateStatus !== 'error' && generation === state.estimateGeneration && mode === getMintWorkspaceMode() &&
    key === mintInputKey(mode) && wallet === window.web3Wallet;
  let timeout;
  try {
    const estimate = async () => {
      const call = await prepareMintCall(mode, wallet, account);
      if (!current()) return;
      state.allowance = call.approvalNeeded ? 'Required' : call.spender ? 'Approved' : 'Not required';
      renderMintWorkspace();
      const [gas, gasPrice, balance] = await Promise.all([
        call.method.estimateGas({ from: account }),
        wallet.eth.getGasPrice(),
        wallet.eth.getBalance(account)
      ]);
      const totalGas = Math.ceil(Number(gas) * 1.2);
      if (!Number.isSafeInteger(totalGas) || totalGas <= 0) throw new Error('Invalid gas estimate.');
      const costWei = BigInt(totalGas) * BigInt(gasPrice);
      return { ...call, mode, account, key, wallet, totalGas, costWei, insufficient: costWei > BigInt(balance) };
    };
    const result = await Promise.race([estimate(), new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('The wallet estimate timed out. Check your connection and retry.')), 15000);
    })]);
    if (!result || !current()) return;
    state.insufficientGas = result.insufficient;
    state.estimateStatus = 'success';
    state.estimateChainId = Number(config.id);
    result.updatedAt = Date.now();
    result.explorer = config.explorer.txUrl;
    state.lastEstimate = result;
    const nativeCost = Number(result.costWei) / 1e18;
    result.fee = '≈' + nativeCost.toLocaleString(undefined, { maximumSignificantDigits: 4 }) + ' ' + config.nativeCurrency.symbol;
    renderMintWorkspace();
    // Price feeds are optional and must never delay a wallet estimate.
    Promise.resolve().then(() => window.fetchNativeTokenPrice?.()).then(price => {
      if (price > 0 && current() && state.lastEstimate === result) {
        result.fee += ' · ' + formatUSD(nativeCost * price);
        document.getElementById('mintPreviewGas').textContent = result.fee;
      }
    }).catch(() => {});
  } catch (error) {
    if (!current()) return;
    state.lastEstimate = null;
    state.estimateStatus = 'error';
    state.estimateChainId = null;
    state.error = friendlyMintError(error);
    renderMintWorkspace();
  } finally {
    clearTimeout(timeout);
  }
}

function openMintReview(mode, estimate) {
  const dialog = document.getElementById('mintReviewDialog');
  const summary = getMintWorkspaceSummary(mode);
  if (estimate.approvalNeeded) {
    summary.title = 'Approve XEN spending';
    summary.amountLabel = 'Allowance';
    summary.amount = formatXenWei(estimate.required, 18) + ' XEN';
    summary.outcome = 'Approval only';
    summary.warning = 'This grants the contract permission to spend the specified amount. The mint or stake requires a separate confirmation.';
  }
  if (!dialog?.showModal) throw new Error('This browser cannot display the transaction review.');
  document.getElementById('mintReviewTitle').textContent = summary.title;
  document.getElementById('mintReviewWarning').textContent = summary.warning;
  const rows = [
    ['Account', estimate.account], ['Network', summary.network], ['Outcome', summary.outcome], [summary.amountLabel, summary.amount],
    estimate.approvalNeeded ? ['Spender', estimate.spender] : ['Maturity', summary.maturity],
    ['Estimated fee (20% gas buffer)', estimate.fee],
    ['Approval', document.getElementById('mintPreviewApproval').textContent]
  ];
  if (!estimate.approvalNeeded) rows.push(['Term', summary.term + ' days']);
  const details = document.getElementById('mintReviewDetails');
  details.replaceChildren(...rows.map(([label, value]) => {
    const row = document.createElement('div');
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = label;
    dd.textContent = value;
    row.append(dt, dd);
    return row;
  }));
  const check = document.getElementById('mintReviewAcknowledge');
  const confirm = document.getElementById('mintReviewConfirm');
  check.checked = false; confirm.disabled = true;
  check.onchange = () => { confirm.disabled = !check.checked; };
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
    dialog.returnValue = 'cancel';
    dialog.showModal();
  });
}

function setMintTransactionStep(step, state, message, txHash, explorer) {
  const panel = document.getElementById('mintTransactionPanel');
  panel.hidden = false;
  panel.dataset.state = state;
  panel.querySelector('[data-step="approve"]').hidden = step !== 'approve';
  const order = ['validate', 'estimate', 'approve', 'submit', 'confirm'];
  const currentIndex = order.indexOf(step);
  document.querySelectorAll('#mintTransactionSteps li').forEach(li => {
    const index = order.indexOf(li.dataset.step);
    li.classList.toggle('is-complete', index < currentIndex || (index === currentIndex && state === 'complete'));
    li.classList.toggle('is-active', index === currentIndex && state === 'active');
    li.classList.toggle('is-error', index === currentIndex && state === 'error');
  });
  const msg = document.getElementById('mintTransactionMessage');
  if (msg) {
    msg.textContent = message || '';
    if (txHash) {
      const link = document.createElement('a');
      link.href = explorer + txHash;
      link.target = '_blank'; link.rel = 'noopener'; link.textContent = ' View on explorer';
      msg.appendChild(link);
    }
  }
}

async function runMintWorkspaceAction(mode) {
  const state = mintWorkspaceState;
  if (state.busy || state.reviewing || mode !== getMintWorkspaceMode()) return;
  if (typeof isPrivacyAccepted === 'function' && !isPrivacyAccepted()) {
    openPrivacyModal();
    return;
  }
  state.reviewing = true;
  let estimate;
  let submittedHash;
  try {
    await refreshMintReadiness();
    if (!canSubmitAction(mode)) return;
    // Re-read the balance, allowance and fee before asking the user to review.
    clearTimeout(state.estimateTimer);
    state.estimateStatus = 'pending';
    state.lastEstimate = null;
    state.allowance = '';
    renderMintWorkspace();
    const generation = ++state.estimateGeneration;
    await estimateMintWorkspaceAction(mode, generation);
    if (generation !== state.estimateGeneration || !canSubmitAction(mode) ||
        !document.getElementById('tab-mint').classList.contains('active')) return;
    estimate = state.lastEstimate;
    if (!await openMintReview(mode, estimate)) return;
    state.busy = true;
    renderMintWorkspace();
    const [chain, accounts] = await Promise.all([
      window.ethereum.request({ method: 'eth_chainId' }),
      window.ethereum.request({ method: 'eth_accounts' })
    ]);
    if (state.lastEstimate !== estimate || estimate.wallet !== window.web3Wallet ||
        estimate.key !== mintInputKey(mode) || mode !== getMintWorkspaceMode() ||
        Number(chain) !== state.estimateChainId || accounts[0]?.toLowerCase() !== estimate.account.toLowerCase()) {
      throw new Error('The account, network or inputs changed. Review the updated estimate.');
    }
    if (Date.now() - estimate.updatedAt >= MINT_FEE_TTL) {
      window.showToast?.('Fee expired. Review the updated estimate before signing.', 'info');
      return;
    }
    const approval = estimate.approvalNeeded;
    setMintTransactionStep(approval ? 'approve' : 'submit', 'active',
      approval ? 'Confirm the exact XEN approval in your wallet.' : 'Confirm the transaction in your wallet.');
    const tx = estimate.method.send({ from: estimate.account, gas: estimate.totalGas });
    tx.once?.('transactionHash', hash => {
      submittedHash = hash;
      setMintTransactionStep(approval ? 'approve' : 'confirm', 'active', 'Waiting for on-chain confirmation…', hash, estimate.explorer);
    });
    const scanMode = mode === 'mint' ? readMintForm().platform : mode;
    const label = approval ? 'XEN approval' : mode === 'stake-xenft' ? 'Stake XENFT mint'
      : mode === 'stake' ? 'XEN stake' : scanMode === 'cointool' ? 'Cointool Mint' : 'XENFT mint';
    await executeWithAutoRescan(tx, label, null, approval ? null : scanMode);
    const receipt = await tx;
    if (!window.txHelper.isConfirmed(receipt)) {
      throw Object.assign(new Error('Transaction was not confirmed successfully.'), { receipt });
    }
    setMintTransactionStep(approval ? 'approve' : 'confirm', 'complete',
      approval ? 'Approval confirmed.' : 'Transaction confirmed.',
      receipt.transactionHash, estimate.explorer);
    if (!approval) {
      window._stakeXenBalanceWei = window._stakeXenftBalanceWei = null;
      Promise.resolve().then(() => window.updateWalletBalanceDisplay?.()).catch(() => {});
    }
  } catch (error) {
    const hash = submittedHash || error?.receipt?.transactionHash;
    const uncertain = hash && error?.receipt?.status == null;
    const message = uncertain ? 'Confirmation unknown. Check the explorer before retrying.' : friendlyMintError(error);
    setMintTransactionStep(estimate?.approvalNeeded ? 'approve' : hash ? 'confirm' : 'submit',
      uncertain ? 'unverified' : 'error', message, hash, estimate?.explorer);
  } finally {
    state.reviewing = false;
    if (state.busy) {
      state.busy = false;
      invalidateMintWorkspaceEstimate();
      refreshMintReadiness();
      if (getStakeCalculatorMode()) loadStakeBalance(mode, false);
    }
  }
}

function friendlyMintError(error) {
  const message = String(error?.message || error || 'Transaction failed.');
  if (error?.code === 4001 || /user rejected|denied transaction|4001/i.test(message)) return 'The wallet request was cancelled. Nothing was submitted.';
  if (/insufficient funds/i.test(message)) return 'Your wallet does not have enough native currency to pay the estimated gas.';
  if (/revert/i.test(message)) return 'The contract rejected this transaction. Recheck the values and balance before retrying.';
  if (/timeout|timed out|network error|failed to fetch|connection/i.test(message)) return 'Wallet connection interrupted. Check the network and retry.';
  if (/exceeds your available|network or inputs changed|contract is unavailable|not confirmed successfully/i.test(message)) return message;
  return 'Wallet request failed. Check the selected network and values, then retry.';
}




// Init
(function initMintTab(){
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initMintTab);
    return;
  }
  document.getElementById('startMintBtn')?.addEventListener('click', () => runMintWorkspaceAction('mint'));
  document.getElementById('startStakeBtn')?.addEventListener('click', () => runMintWorkspaceAction('stake'));
  document.getElementById('startStakeXenftBtn')?.addEventListener('click', () => runMintWorkspaceAction('stake-xenft'));
  document.getElementById('mintReadinessAction')?.addEventListener('click', switchMintWorkspaceNetwork);
  document.getElementById('mintEstimateRetry')?.addEventListener('click', invalidateMintWorkspaceEstimate);
  document.getElementById('tab-mint')?.addEventListener('click', event => {
    if (event.target?.closest?.('[data-pct], #btnSetMaxTerm, #btnStakeSetMaxTerm, #btnStakeXenftSetMaxTerm, #btnStakeGetBalance, #btnStakeXenftGetBalance')) {
      setTimeout(invalidateMintWorkspaceEstimate, 0);
    }
  });
  const tab = document.getElementById('tab-mint');
  const resetProgress = () => {
    if (!mintWorkspaceState.busy) document.getElementById('mintTransactionPanel').hidden = true;
  };
  tab.addEventListener('input', resetProgress, true);
  tab.addEventListener('change', event => { if (event.target.tagName === 'SELECT') resetProgress(); }, true);
  tab.addEventListener('keydown', event => {
    const group = event.target.closest('[role="radiogroup"]');
    if (!group || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const items = [...group.querySelectorAll('[role="radio"]')];
    const offset = ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : -1;
    const next = items[(items.indexOf(event.target) + offset + items.length) % items.length];
    next.click();
    next.focus();
  });
  document.querySelectorAll('[data-mint-action]').forEach(card => card.addEventListener('click', () => {
    const select = document.getElementById('mintAction');
    if (!select) return;
    select.value = card.dataset.mintAction;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }));
  document.querySelectorAll('[data-mint-platform]').forEach(card => card.addEventListener('click', () => {
    const select = document.getElementById('mintPlatform');
    if (!select) return;
    select.value = card.dataset.mintPlatform;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }));
  document.getElementById('btnSetMaxTerm')?.addEventListener('click', setMaxTermFromXEN);
  document.getElementById('mintTermDays')?.addEventListener('input', updateTermPreview);
  document.getElementById('mintTermDays')?.addEventListener('input', invalidateMintWorkspaceEstimate);
  document.getElementById('mintVmus')?.addEventListener('input', invalidateMintWorkspaceEstimate);
  document.getElementById('btnStakeSetMaxTerm')?.addEventListener('click', () => {
    const el = document.getElementById('stakeTermDays'); if (!el) return;
    el.value = '1000'; updateStakeTermPreview();
  });
  document.getElementById('stakeTermDays')?.addEventListener('input', updateStakeTermPreview);
  document.getElementById('stakeTermDays')?.addEventListener('input', invalidateMintWorkspaceEstimate);
  document.getElementById('stakeAmount')?.addEventListener('input', updateStakeStartEnabled);
  document.getElementById('stakeAmount')?.addEventListener('input', invalidateMintWorkspaceEstimate);
  attachStakePercentHandlers();
  document.getElementById('btnStakeGetBalance')?.addEventListener('click', () => prefillStakeAmountFromBalance(true));
  
  // Stake XENFT event handlers
  document.getElementById('btnStakeXenftSetMaxTerm')?.addEventListener('click', () => {
    document.getElementById('stakeXenftTermDays').value = '1000';
    updateStakeXenftTermPreview();
    console.log('[STAKE-XENFT] Max term set to 1000 days (fixed maximum for Stake XENFTs).');
  });
  
  document.getElementById('stakeXenftTermDays')?.addEventListener('input', updateStakeXenftTermPreview);
  document.getElementById('stakeXenftTermDays')?.addEventListener('input', invalidateMintWorkspaceEstimate);
  document.getElementById('stakeXenftAmount')?.addEventListener('input', updateStakeXenftStartEnabled);
  document.getElementById('stakeXenftAmount')?.addEventListener('input', invalidateMintWorkspaceEstimate);
  
  // Stake XENFT balance button
  document.getElementById('btnStakeXenftGetBalance')?.addEventListener('click', () => prefillStakeXenftAmountFromBalance(true));
  
  // Attach percent handlers for Stake XENFT
  updateStakeXenftTermPreview();


// NEW: toggle XENFT UI
  document.getElementById('mintPlatform')?.addEventListener('change', () => {
    const show = (document.getElementById('mintPlatform').value === 'xenft');
    if (document.getElementById('xenftOptionsRow')) document.getElementById('xenftOptionsRow').style.display = show ? 'grid' : 'none';

    const kind = (document.getElementById('xenftKind')?.value || 'regular');
    if (document.getElementById('xenftBurnWrap')) document.getElementById('xenftBurnWrap').style.display = (show && kind === 'apex') ? 'block' : 'none';
    if (document.getElementById('apexTierWrap')) document.getElementById('apexTierWrap').style.display = (show && kind === 'apex') ? 'block' : 'none';

    if (show && kind === 'apex') presetBurnForSelection();
    invalidateMintWorkspaceEstimate();
  });


  document.getElementById('xenftKind')?.addEventListener('change', () => {
    const kind = (document.getElementById('xenftKind')?.value || 'regular');
    const showBurn = (kind === 'apex');

    if (document.getElementById('xenftBurnWrap')) document.getElementById('xenftBurnWrap').style.display = showBurn ? 'block' : 'none';
    if (document.getElementById('apexTierWrap')) document.getElementById('apexTierWrap').style.display = (kind === 'apex') ? 'block' : 'none';

    if (showBurn) presetBurnForSelection();
    invalidateMintWorkspaceEstimate();
  });



  document.getElementById('apexTier')?.addEventListener('change', () => {
    presetBurnForSelection();
    invalidateMintWorkspaceEstimate();
  });
  document.getElementById('xenftBurn')?.addEventListener('input', () => {
    const hr = document.getElementById('xenftBurnHuman');
    if (hr) hr.textContent = formatShortNumber(document.getElementById('xenftBurn').value);
    invalidateMintWorkspaceEstimate();
  });

  window.updateMintConnectHint = updateMintStartEnabled;
  window.updateStakeConnectHint = updateStakeStartEnabled;
  window.updateStakeXenftConnectHint = updateStakeXenftStartEnabled;

  // Defer the optional max term RPC until the workspace is first opened.
  (function(){
    const el = document.getElementById('mintTermDays');
    if (!el) return;
    // Load chain-specific mintTermDays
    const saved = (localStorage.getItem(getChainStorageKey('mintTermDays')) || '').trim();
    if (saved) {
      el.value = saved;
      updateTermPreview();
    } else {
      updateTermPreview();
      const loadTerm = event => {
        if (event.detail.tabId !== 'tab-mint') return;
        document.removeEventListener('tabChanged', loadTerm);
        if (!localStorage.getItem(getChainStorageKey('mintTermDays'))) setMaxTermFromXEN();
      };
      document.addEventListener('tabChanged', loadTerm);
    }
  })();

  // Default stake preview
  (function(){
    const el = document.getElementById('stakeTermDays');
    if (!el) return;
    el.value = '1000';
    updateStakeTermPreview();
  })();
  // DELETED: updateMintGasBadge();
  setInterval(refreshExpiredFee, 5000);
  document.addEventListener('visibilitychange', refreshExpiredFee);
  window.addEventListener('focus', refreshExpiredFee);
  document.getElementById('refreshBalancesBtn').addEventListener('click', () => {
    if (mintWorkspaceState.busy || mintWorkspaceState.reviewing) return;
    invalidateMintWorkspaceEstimate();
    if (getStakeCalculatorMode()) loadStakeBalance(getStakeCalculatorMode(), false);
  });
// initial toggle state
  (function(){
    const show = (document.getElementById('mintPlatform')?.value === 'xenft');
    const kind = (document.getElementById('xenftKind')?.value || 'regular');
    const showBurn = (kind === 'apex');
    if (document.getElementById('xenftOptionsRow')) document.getElementById('xenftOptionsRow').style.display = show ? 'grid' : 'none';
    if (document.getElementById('xenftBurnWrap')) document.getElementById('xenftBurnWrap').style.display = showBurn ? 'block' : 'none';
    if (document.getElementById('apexTierWrap')) document.getElementById('apexTierWrap').style.display = (kind === 'apex') ? 'block' : 'none';
    if (show && showBurn) presetBurnForSelection();
  })();

  // Action toggle (Mint vs Stake vs Stake XENFT)
  (function(){
    const sel = document.getElementById('mintAction');
    const onChange = () => {
      document.getElementById('mintTransactionPanel').hidden = true;
      const mode = sel?.value || 'mint';
      const showMint = (mode === 'mint');
      const showStake = (mode === 'stake');
      const showStakeXenft = (mode === 'stake-xenft');
      
      // Hide/show minting controls/actions
      const mintCtrls = document.getElementById('mintControls');
      if (mintCtrls) mintCtrls.style.display = showMint ? 'grid' : 'none';
      const mintActs = document.getElementById('mintActions');
      if (mintActs) mintActs.style.display = showMint ? 'flex' : 'none';
      
      // Show/hide stake controls/actions
      document.getElementById('stakeControls').style.display = showStake ? 'grid' : 'none';
      document.getElementById('stakeActions').style.display = showStake ? 'flex' : 'none';
      
      // Show/hide stake XENFT controls/actions
      const stakeXenftCtrls = document.getElementById('stakeXenftControls');
      if (stakeXenftCtrls) stakeXenftCtrls.style.display = showStakeXenft ? 'grid' : 'none';
      const stakeXenftActs = document.getElementById('stakeXenftActions');
      if (stakeXenftActs) stakeXenftActs.style.display = showStakeXenft ? 'flex' : 'none';
      
      if (showStake) prefillStakeAmountFromBalance();
      if (showStakeXenft) prefillStakeXenftAmountFromBalance();
      updateStakeCalculator();
      invalidateMintWorkspaceEstimate();
    };
    if (sel) { sel.addEventListener('change', onChange); onChange(); }
  })();

  // Expose helpers so wallet connect flow can trigger prefill
  window.prefillStakeAmountFromBalance = prefillStakeAmountFromBalance;
  window.prefillStakeXenftAmountFromBalance = prefillStakeXenftAmountFromBalance;
  window.updateMintStartEnabled = updateMintStartEnabled;
  window.updateStakeStartEnabled = updateStakeStartEnabled;
  window.updateStakeXenftStartEnabled = updateStakeXenftStartEnabled;
  window.updateStakeCalculator = updateStakeCalculator;
  window.updateWalletActionState = updateWalletActionState;
  if (window.chainManager?.onChainChange) {
    window.chainManager.onChainChange(() => setTimeout(() => { updateStakeCalculator(); refreshMintReadiness(); }, 0));
  }
  window.ethereum?.on?.('chainChanged', () => setTimeout(refreshMintReadiness, 0));
  window.ethereum?.on?.('accountsChanged', () => setTimeout(refreshMintReadiness, 0));
  document.addEventListener('tabChanged', event => {
    if (event.detail?.tabId === 'tab-mint' && !mintWorkspaceState.busy && !mintWorkspaceState.reviewing) {
      invalidateMintWorkspaceEstimate();
      refreshMintReadiness();
    }
  });
  updateWalletActionState();
  updateStakeCalculator();
  refreshMintReadiness();
})();
