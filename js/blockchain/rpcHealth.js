import { chainManager } from '../config/chainConfig.js';

const field = document.getElementById('customRPC');
const limit = document.getElementById('rpcFailureLimit');
const automatic = document.getElementById('rpcAutoRefresh');
const currentChain = () => chainManager.getCurrentChain();
const setting = name => currentChain() + '_' + name;
const activeUrls = () => window.splitMultiLineValue(field.value, 'rpc');
const key = url => url.replace(/\/+$/, '');
const healthKey = chain => chain + '_rpcHealth';
const statsKey = chain => chain + '_rpcChecks';
// Keep credential-bearing URLs out of the statistics store.
const statsId = url => window.Web3.utils.keccak256(key(url));
let scanController;

function readMap(storageKey) {
  try {
    return new Map(JSON.parse(localStorage.getItem(storageKey) || '[]'));
  } catch {
    return new Map();
  }
}

const readHealth = chain => readMap(healthKey(chain));

function available(urls, chain = currentChain()) {
  const health = readHealth(chain);
  return urls.filter(url => !health.get(key(url))?.inactive);
}

function recordChecks(chain, results) {
  if (!window.Web3?.utils?.keccak256) return;
  const stats = readMap(statsKey(chain));
  for (const { url, ok, ms } of results) {
    const id = statsId(url);
    const previous = stats.get(id) || { count: 0, failed: 0 };
    stats.set(id, {
      count: previous.count + 1, failed: previous.failed + Number(!ok),
      ms: ok ? ms : null, at: Date.now()
    });
  }
  // Drop entries when a custom endpoint is removed.
  const keep = new Set([...activeUrls(), ...chainManager.getRPCEndpoints()].map(statsId));
  for (const [id, item] of readHealth(chain)) if (item.inactive) keep.add(statsId(id));
  const entries = [...stats].filter(([id]) => keep.has(id));
  localStorage.setItem(statsKey(chain), JSON.stringify(entries));
}

function renderStats(health) {
  const stats = readMap(statsKey(currentChain()));
  const body = document.getElementById('rpcStats');
  const urls = activeUrls();
  if (!urls.length) urls.push(...chainManager.getRPCEndpoints());
  for (const item of health.values()) if (item.inactive) urls.push(item.url);
  body.replaceChildren();
  for (const url of new Set(urls)) {
    const data = window.Web3?.utils?.keccak256 && stats.get(statsId(url));
    const row = body.insertRow();
    const host = window.scanRpcHost(url) || 'Invalid URL';
    const inactive = health.get(key(url))?.inactive;
    row.insertCell().textContent = host + (inactive ? ' (inactive)' : '');
    row.insertCell().textContent = !data ? '—' : data.ms ? data.ms + ' ms' : 'Failed';
    row.insertCell().textContent = data ? data.failed + '/' + data.count : '—';
    row.insertCell().textContent = data ? Math.round(100 * (1 - data.failed / data.count)) + '%' : '—';
    if (data) {
      row.dataset.state = data.ms ? 'ok' : 'failed';
      row.title = 'Checked ' + new Date(data.at).toLocaleString();
    }
  }
}

const checkButton = document.getElementById('rpcCheck');
const checkStatus = document.getElementById('rpcCheckStatus');
checkButton.onclick = async () => {
  const chain = currentChain();
  const urls = activeUrls();
  if (!urls.length) urls.push(...chainManager.getRPCEndpoints());
  checkButton.disabled = true;
  try {
    const results = await probe([...new Set(urls)], chainManager.getCurrentConfig().id, ({ done, total }) => {
      if (currentChain() === chain) checkStatus.textContent = 'Checking ' + done + ' / ' + total;
    });
    if (chain !== currentChain()) return;
    recordChecks(chain, results);
    render();
    checkStatus.textContent = 'Checked at ' + new Date().toLocaleTimeString();
  } catch {
    checkStatus.textContent = 'Could not save check results.';
  } finally {
    checkButton.disabled = false;
  }
};

function saveList(urls) {
  chainManager.saveRPCEndpoints(urls);
  field.value = chainManager.getRPCEndpoints().join('\n');
  if (field.dataset.focusChain) field.dataset.lastManualValue = field.value;
  window.validateInputs?.();
}

function render() {
  const health = readHealth(currentChain());
  renderStats(health);
  const warnings = document.getElementById('rpcWarnings');
  const list = document.getElementById('rpcInactiveList');
  warnings.replaceChildren();
  list.replaceChildren();
  const active = activeUrls().map(key);
  for (const [id, { url, failures, inactive }] of health) {
    const line = active.indexOf(id);
    if (!inactive && line < 0) continue;
    const row = document.createElement('div');
    const host = window.scanRpcHost(url) || 'Invalid URL';
    const count = failures + (failures === 1 ? ' failed scan' : ' failed scans');
    if (!inactive) {
      row.textContent = 'Line ' + (line + 1) + ' · ' + host + ' · ' + count;
      warnings.append(row);
      continue;
    }
    row.textContent = host + ' · ' + count;
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.textContent = 'Restore';
    restore.onclick = () => {
      const latest = readHealth(currentChain());
      if (!latest.get(id)?.inactive) return render();
      latest.delete(id);
      localStorage.setItem(healthKey(currentChain()), JSON.stringify([...latest]));
      if (!activeUrls().some(item => key(item) === id)) saveList([...activeUrls(), url]);
      render();
    };
    row.append(restore);
    list.append(row);
  }
  document.getElementById('rpcInactiveCount').textContent = list.childElementCount;
  document.getElementById('rpcInactive').hidden = !list.childElementCount;
}

function loadSettings() {
  checkStatus.textContent = '';
  limit.value = localStorage.getItem(setting('rpcFailureLimit')) || '3';
  automatic.checked = localStorage.getItem(setting('rpcAutoRefresh')) === 'true';
  render();
}

limit.addEventListener('change', () => {
  if (!limit.value || !limit.validity.valid) limit.value = localStorage.getItem(setting('rpcFailureLimit')) || '3';
  localStorage.setItem(setting('rpcFailureLimit'), limit.value);
});
automatic.addEventListener('change', () => {
  localStorage.setItem(setting('rpcAutoRefresh'), String(automatic.checked));
});
field.addEventListener('blur', () => {
  const health = readHealth(currentChain());
  const active = new Set(activeUrls().map(key));
  // Manually pasting an inactive endpoint back into the list restores it.
  for (const [id, state] of health) {
    const restored = state.inactive && active.has(id);
    const removed = !state.inactive && !active.has(id);
    if (restored || removed) health.delete(id);
  }
  localStorage.setItem(healthKey(currentChain()), JSON.stringify([...health]));
  recordChecks(currentChain(), []);
  render();
});

async function check(url, chainId, signal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => controller.abort(), 5000);
  async function request(method) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] }),
      signal: controller.signal
    });
    if (!response.ok) throw new Error('RPC unavailable');
    const data = await response.json();
    if (data.error || typeof data.result !== 'string' || !/^0x[0-9a-f]+$/i.test(data.result)) throw new Error('Invalid RPC response');
    return Number(data.result);
  }
  try {
    if (!/^https?:\/\//i.test(url)) throw new Error('Invalid RPC URL');
    if (await request('eth_chainId') !== Number(chainId)) throw new Error('Wrong chain');
    const start = performance.now();
    await request('eth_blockNumber');
    return { url, ok: true, ms: Math.max(1, Math.round(performance.now() - start)) };
  } catch {
    return { url, ok: false };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
}

async function probe(urls, chainId, progress, signal) {
  const results = [];
  const active = new Set();
  let failed = 0;
  const pending = urls.values();
  const report = () => progress?.({ total: urls.length, done: results.length, active: [...active], failed });
  async function worker() {
    for (const url of pending) {
      if (signal?.aborted) return;
      active.add(url);
      report();
      const result = await check(url, chainId, signal);
      results.push(result);
      if (!result.ok) failed++;
      active.delete(url);
      report();
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, urls.length) }, worker));
  return results;
}

// One batch covers every address and every scanner in Scan All.
function startScan() {
  const chain = currentChain();
  const urls = activeUrls();
  if (!urls.length) urls.push(...chainManager.getRPCEndpoints());
  const unique = [...new Map(urls.map(url => [key(url), url])).values()];
  scanController = new AbortController();
  const { signal } = scanController;
  const checks = probe(unique, chainManager.getCurrentConfig().id, null, signal);
  return async () => {
    const results = await checks;
    if (signal.aborted || navigator.onLine === false || currentChain() !== chain) return;
    if (document.activeElement === field && field.value !== urls.join('\n')) return;
    const health = readHealth(chain);
    const active = activeUrls();
    const current = active.length ? active : chainManager.getRPCEndpoints();
    const ids = new Set(current.map(key));
    const threshold = Number(localStorage.getItem(setting('rpcFailureLimit'))) || 3;
    for (const { url, ok } of results) {
      const id = key(url);
      if (!ids.has(id) || health.get(id)?.inactive) continue;
      if (ok) health.delete(id);
      else {
        const failures = (health.get(id)?.failures || 0) + 1;
        health.set(id, { url, failures, inactive: failures >= threshold });
      }
    }
    localStorage.setItem(healthKey(chain), JSON.stringify([...health]));
    recordChecks(chain, results);
    const remaining = available(current);
    // Put responding endpoints first so a dead primary doesn't block the next scan.
    remaining.sort((a, b) => Number(health.has(key(a))) - Number(health.has(key(b))));
    if (remaining.join('\n') !== current.join('\n')) saveList(remaining);
    render();
  };
}

window.rpcHealth = { available, probe, startScan, render, cancelScan: () => scanController?.abort() };
loadSettings();
chainManager.onChainChange(() => queueMicrotask(loadSettings));
document.addEventListener('tabChanged', event => {
  if (event.detail.tabId === 'tab-settings') loadSettings();
});
