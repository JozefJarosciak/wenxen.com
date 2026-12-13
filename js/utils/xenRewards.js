// Shared by the dashboard, mint calculator and Cointool worker.
globalThis.xenRewards = (() => {
  function stakeYield(amountWei, apy, termDays) {
    if (amountWei <= 0n || !Number.isSafeInteger(apy) || apy <= 0 ||
        !Number.isSafeInteger(termDays) || termDays < 1 || termDays > 1000) return 0n;
    // XENCrypto truncates the rate before multiplying by the principal.
    const rate = BigInt(apy) * BigInt(termDays) * 1000000n / 365n;
    return amountWei * rate / 100000000n;
  }

  const eaa = rank => Math.max(100 - Math.floor(rank / 100000), 0);

  function mintTime(row) {
    const timestamp = Number(row.Mint_TS || row.Mint_Timestamp || row.mintTs || row.mintTimestamp);
    if (timestamp > 0) return timestamp;
    const maturity = Number(row.Maturity_TS || row.Maturity_Timestamp || row.maturityTs);
    const term = Number(row.Term || row.term);
    return maturity > 0 && term > 0 ? maturity - term * 86400 : 0;
  }

  // Each triple holds first rank, consecutive count and AMP * (1000 + EAA).
  function appendRank(runs, rank, factor) {
    if (!Number.isSafeInteger(rank) || rank <= 0) return;
    const scaled = Math.round(factor * 1000) || 0;
    const i = runs.length - 3;
    if (i >= 0 && runs[i] + runs[i + 1] === rank && runs[i + 2] === scaled) {
      runs[i + 1]++;
    } else {
      runs.push(rank, 1, scaled);
    }
  }

  // Match the contract's 64.64 log2 near whole-token rounding boundaries.
  function fixedLog2(delta) {
    const n = BigInt(delta);
    const msb = BigInt(n.toString(2).length - 1);
    let x = n << (127n - msb);
    let result = msb << 64n;
    for (let bit = 63n; bit >= 0n; bit--) {
      x *= x;
      const high = x >> 255n;
      result += high << bit;
      x >>= 127n + high;
    }
    return result;
  }

  function mintRange(globalRank, first, count, term, scaledFactor) {
    if (!Number.isSafeInteger(first) || first <= 0 || !Number.isSafeInteger(count) ||
        count <= 0 || !Number.isSafeInteger(globalRank) || globalRank <= 0 ||
        !Number.isSafeInteger(term) || term <= 0 || !Number.isSafeInteger(scaledFactor) || scaledFactor <= 0) return 0;
    const multiplier = term * scaledFactor;
    let total = 0;
    for (let i = 0; i < count; i++) {
      const delta = Math.max(globalRank - first - i, 2);
      const log = Math.log2(delta);
      const value = log * multiplier / 1000;
      // Use the fast path for large portfolios unless rounding could affect the floor.
      if (!Number.isInteger(log) && Math.abs(value - Math.round(value)) < 1e-6) {
        total += Number(fixedLog2(delta) * BigInt(multiplier) / (1000n << 64n));
      } else {
        total += Math.floor(value);
      }
    }
    return total;
  }

  return { stakeYield, eaa, mintTime, appendRank, mintRange };
})();
