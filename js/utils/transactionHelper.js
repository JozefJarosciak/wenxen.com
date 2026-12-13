// Transaction Helper - Simplifies auto-rescan integration
// This module provides a simple wrapper for blockchain transactions with automatic rescan

(function() {
  function emitTransactionState(state, detail = {}) {
    try {
      window.dispatchEvent(new CustomEvent('wenxen:transaction-state', {
        detail: { state, ...detail }
      }));
    } catch (_) {}
  }

  function normalizeSubmittedTx(tx, hash = '') {
    if (typeof tx === 'string') {
      return {
        transactionHash: tx,
        hash: tx,
        submitted: true,
        pendingReceipt: true
      };
    }

    const txHash = hash || tx?.transactionHash || tx?.hash || '';
    if (!txHash) return tx || {};

    return {
      ...(tx || {}),
      transactionHash: txHash,
      hash: txHash,
      submitted: true,
      pendingReceipt: tx?.blockNumber == null
    };
  }

  function waitForTransactionSubmission(txPromise) {
    const canListen = txPromise && (typeof txPromise.once === 'function' || typeof txPromise.on === 'function');
    if (!canListen) return Promise.resolve(txPromise);

    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = tx => {
        if (settled) return;
        settled = true;
        resolve(tx);
      };
      const fail = err => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const listen = typeof txPromise.once === 'function'
        ? txPromise.once.bind(txPromise)
        : txPromise.on.bind(txPromise);

      try {
        listen('transactionHash', hash => settle(normalizeSubmittedTx(null, hash)));
      } catch (_) {}
      try {
        listen('receipt', receipt => settle(normalizeSubmittedTx(receipt)));
      } catch (_) {}
      try {
        listen('error', fail);
      } catch (_) {}

      // Keep consuming the underlying promise after an early tx-hash resolve so
      // a later receipt/revert does not become an unhandled rejection.
      Promise.resolve(txPromise)
        .then(receipt => settle(normalizeSubmittedTx(receipt)))
        .catch(fail);
    });
  }

  // Return the hash promptly for batch claims, but track the receipt separately.
  async function executeWithAutoRescan(txPromise, txType, tokenId, mode) {
    const chain = window.chainManager?.getCurrentChain();
    const account = window.connectedAccount;
    const detail = { txType, tokenId, chain, account, mode };
    const receipt = Promise.resolve(txPromise);
    // The wallet may reject before emitting any Web3 event.
    receipt.catch(() => {});
    let tx;
    try {
      tx = await waitForTransactionSubmission(txPromise);
      detail.txHash = tx?.transactionHash || tx?.hash;
      if (!detail.txHash) throw new Error('Missing transaction hash.');
    } catch (error) {
      emitTransactionState('failed', { ...detail, error });
      throw error;
    }
    emitTransactionState('submitted', detail);
    receipt.then(result => {
      const status = result?.status;
      if (status == null) return;
      if (!isConfirmed(result)) {
        emitTransactionState('failed', { ...detail, receipt: result });
        return;
      }
      emitTransactionState('confirmed', { ...detail, receipt: result });
      if (mode) window.autoRescanManager?.scheduleRescan(mode, detail.txHash, chain);
    }, error => emitTransactionState(error?.receipt ? 'failed' : 'unverified', { ...detail, error }));
    return tx;
  }

  function isConfirmed(receipt) {
    return receipt?.status === true || Number(receipt?.status) === 1;
  }

  // Simplified wrapper for common transaction patterns
  function wrapTx(txFunction) {
    return async function(...args) {
      const txType = args[args.length - 2] || 'Transaction';
      const tokenId = args[args.length - 1];
      
      try {
        const txPromise = txFunction.apply(this, args.slice(0, -2));
        return await executeWithAutoRescan(txPromise, txType, tokenId);
      } catch (err) {
        throw err;
      }
    };
  }
  
  // Global helper for easy integration
  window.txHelper = {
    execute: executeWithAutoRescan,
    isConfirmed,
    wrap: wrapTx
  };
  
  // Also expose executeWithAutoRescan directly for backward compatibility
  window.executeWithAutoRescan = executeWithAutoRescan;
  
  // Transaction helper initialized
})();
