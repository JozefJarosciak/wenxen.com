// Keep the latest wallet activity in this browser tab, scoped to account and network.
(() => {
  const dialog = document.getElementById('txHistory');
  const open = document.getElementById('txHistoryOpen');
  const clear = document.getElementById('txHistoryClear');
  const list = document.getElementById('txHistoryRows');
  const tab = document.getElementById('tab-button-mint');
  const key = (chain, account) => 'transactions:' + chain + ':' + account?.toLowerCase();
  const currentKey = () => key(window.chainManager?.getCurrentChain(), window.connectedAccount);
  const labels = { submitted: 'Pending', confirmed: 'Confirmed', failed: 'Failed', unverified: 'Check explorer' };
  const histories = new Map();
  const validHash = hash => /^0x[0-9a-f]{64}$/i.test(hash);

  function read(id) {
    if (!histories.has(id)) {
      let rows = [];
      try {
        rows = JSON.parse(sessionStorage.getItem(id) || '[]').filter(row => validHash(row.txHash));
      } catch {}
      histories.set(id, rows);
    }
    return histories.get(id);
  }

  function save(id, rows) {
    histories.set(id, rows);
    try { sessionStorage.setItem(id, JSON.stringify(rows)); } catch {}
    if (id === currentKey()) render();
  }

  function render() {
    open.hidden = !window.connectedAccount;
    if (open.hidden && dialog.open) dialog.close();
    const rows = open.hidden ? [] : read(currentKey());
    const pending = rows.filter(row => row.state === 'submitted').length;
    open.textContent = pending ? 'Pending (' + pending + ')' : 'History';
    tab.classList.toggle('has-pending', pending > 0);
    tab.setAttribute('aria-label', pending ? 'Mint/Stake, ' + pending + ' pending' : 'Mint/Stake');
    if (!dialog.open) return;
    document.getElementById('txHistoryScope').textContent =
      window.chainManager.getCurrentConfig().name + ' · ' + window.connectedAccount.slice(0, 8) + '… · This browser tab';
    list.replaceChildren();
    if (!rows.length) list.textContent = 'No transactions yet.';
    clear.hidden = !rows.some(row => ['confirmed', 'failed'].includes(row.state));
    for (const row of rows) {
      const item = document.createElement('li');
      const title = document.createElement('strong');
      title.textContent = row.name;
      const status = document.createElement('span');
      status.dataset.state = row.state;
      status.textContent = labels[row.state];
      const time = document.createElement('small');
      time.textContent = new Date(row.at).toLocaleString();
      const link = document.createElement('a');
      link.href = window.chainManager.getExplorerUrl('tx', row.txHash);
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = row.txHash.slice(0, 8) + '…' + row.txHash.slice(-4) + ' ↗';
      link.title = row.txHash;
      item.append(title, status, time, link);
      list.append(item);
    }
  }

  window.addEventListener('wenxen:transaction-state', ({ detail }) => {
    const { chain, account, txHash, state, txType, tokenId } = detail;
    if (!chain || !account || !validHash(txHash)) return;
    const id = key(chain, account);
    const rows = read(id);
    const existing = rows.find(row => row.txHash === txHash);
    if (existing) existing.state = state;
    else rows.unshift({ txHash, state, name: txType + (tokenId == null ? '' : ' #' + tokenId), at: Date.now() });
    save(id, rows.filter((row, index) => index < 30 || row.state === 'submitted'));
  });

  open.onclick = async () => {
    dialog.showModal();
    render();
    const id = currentKey();
    const wallet = window.web3Wallet;
    try {
      if (Number(await wallet.eth.getChainId()) !== Number(window.chainManager.getCurrentConfig().id) || id !== currentKey()) return;
      for (const row of read(id)) {
        if (!dialog.open || id !== currentKey()) break;
        if (!['submitted', 'unverified'].includes(row.state)) continue;
        const receipt = await wallet.eth.getTransactionReceipt(row.txHash);
        if (receipt?.status == null || id !== currentKey()) continue;
        row.state = window.txHelper.isConfirmed(receipt) ? 'confirmed' : 'failed';
        save(id, read(id));
      }
    } catch { /* Explorer links remain available if the wallet is offline. */ }
  };
  clear.onclick = () => save(currentKey(), read(currentKey()).filter(row => !['confirmed', 'failed'].includes(row.state)));
  document.addEventListener('mintWalletChanged', render);
  document.addEventListener('tabChanged', render);
})();
