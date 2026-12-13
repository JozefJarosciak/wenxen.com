// Centralized Auto-Rescan System
// Monitors wallet transactions and triggers automatic rescans after successful operations

(function() {
  const autoRescanManager = {
    timer: null,
    enabled: false, // Disabled by default
    delay: 120000, // 2 minutes (120 seconds) default - Etherscan needs time to index
    pendingTxs: new Map(),

    // Initialize from localStorage
    init() {
      // Load enabled state (default: false)
      const savedEnabled = localStorage.getItem('autoRescanEnabled');
      this.enabled = savedEnabled === 'true';

      // Load delay (default: 120 seconds = 120000ms)
      const savedDelay = localStorage.getItem('autoRescanDelay');
      if (savedDelay) {
        const delaySeconds = parseInt(savedDelay, 10);
        if (Number.isFinite(delaySeconds) && delaySeconds >= 30 && delaySeconds <= 300) {
          this.delay = delaySeconds * 1000;
        }
      }

    },

    // Each confirmed transaction gets its full indexing delay.
    scheduleRescan(mode, hash, chain) {
      if (!this.enabled || !hash || !chain) return;
      if (!['stake', 'stake-xenft', 'xenft', 'cointool'].includes(mode)) return;
      this.pendingTxs.set(chain + ':' + hash, { mode, chain, due: Date.now() + this.delay });
      if (this.pendingTxs.size === 1) window.showToast?.('Confirmed. Auto-rescan in ' + this.delay / 1000 + ' seconds.', 'info');
      this.arm();
    },

    arm() {
      clearTimeout(this.timer);
      if (!this.enabled || !this.pendingTxs.size) return;
      const due = Math.min(...Array.from(this.pendingTxs.values(), item => item.due));
      this.timer = setTimeout(() => this.flush(), Math.max(500, due - Date.now()));
    },

    async flush() {
      if (!this.enabled) return;
      const button = document.getElementById('scanBtn');
      const chain = window.chainManager?.getCurrentChain();
      const ready = [...this.pendingTxs].filter(([, item]) => item.due <= Date.now());
      const modes = new Set();
      for (const [id, item] of ready) {
        if (item.chain !== chain) {
          window.showToast?.('Switch back to ' + item.chain + ' and scan to refresh your transaction.', 'info');
        } else if (button?.hasAttribute('aria-busy') || window.__scanUnifiedActive) {
          item.due = Date.now() + 5000;
          continue;
        } else if (!button || button.disabled || !window.runConfirmedScan) {
          window.showToast?.('Auto-rescan unavailable. Check scan settings and scan manually.', 'info');
        } else {
          modes.add(item.mode);
        }
        this.pendingTxs.delete(id);
      }
      for (const mode of modes) {
        if (!this.enabled || chain !== window.chainManager.getCurrentChain()) break;
        try {
          await window.runConfirmedScan(mode);
        } catch {
          window.showToast?.('Auto-rescan failed. Please scan again.', 'error');
        }
      }
      this.arm();
    },

    // Enable/disable auto-rescan
    setEnabled(enabled) {
      this.enabled = enabled;
      if (!enabled) { clearTimeout(this.timer); this.pendingTxs.clear(); }
      localStorage.setItem('autoRescanEnabled', String(enabled));
      console.log(`[Auto-Rescan] ${enabled ? 'Enabled' : 'Disabled'}`);
    },

    // Set custom delay (in seconds)
    setDelay(delaySeconds) {
      const seconds = Math.max(30, Math.min(300, delaySeconds)); // Clamp between 30-300
      this.delay = seconds * 1000;
      localStorage.setItem('autoRescanDelay', String(seconds));
      console.log(`[Auto-Rescan] Delay set to ${seconds}s (${this.delay}ms)`);
    }
  };

  // Initialize on load
  autoRescanManager.init();

  // Make it globally available
  window.autoRescanManager = autoRescanManager;
})();
