// Launch X-Ray scanner (17/12/2026): who bought a pump.fun launch in its first 5 seconds, and were they fresh wallets?
// Runs in the browser (and in Node 18+ for tests). Only public Solana RPC calls, no key, no server.
const XRAY = (() => {
  const RPCS = ['https://solana-rpc.publicnode.com'];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let gap = 120, last = 0;

  async function rpc(method, params, tries = 6) {
    let err;
    for (let k = 0; k < tries; k++) {
      const wait = last + gap - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
      try {
        const res = await fetch(RPCS[k % RPCS.length], {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        });
        const j = await res.json();
        if (j.error) {
          err = j.error.message || JSON.stringify(j.error);
          if (/rate|429|limit/i.test(err)) { gap = Math.min(1500, gap * 1.6); await sleep(600 * (k + 1)); continue; }
          throw new Error(err);
        }
        return j.result;
      } catch (e) { err = String(e.message || e); await sleep(500 * (k + 1)); }
    }
    throw new Error(method + ': ' + err);
  }

  // all signatures back to the creation (oldest last); fresh launches need one page
  async function history(addr, maxPages, onPage) {
    let before = null, all = [];
    for (let p = 0; p < maxPages; p++) {
      const opt = { limit: 1000 }; if (before) opt.before = before;
      const r = await rpc('getSignaturesForAddress', [addr, opt]);
      all = all.concat(r); if (onPage) onPage(all.length);
      if (r.length < 1000) return { sigs: all, complete: true };
      before = r[r.length - 1].signature;
    }
    return { sigs: all, complete: false };
  }

  // ---- base58 / PDA (the bonding-curve account only sees curve trades: far fewer transactions than the mint)
  const A58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function b58d(s) {
    let n = 0n; for (const c of s) { const i = A58.indexOf(c); if (i < 0) throw new Error('invalid address'); n = n * 58n + BigInt(i); }
    const out = []; while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; }
    for (const c of s) { if (c === '1') out.unshift(0); else break; }
    while (out.length < 32) out.unshift(0);
    return Uint8Array.from(out);
  }
  function b58e(b) {
    let n = 0n; for (const x of b) n = (n << 8n) | BigInt(x);
    let s = ''; while (n > 0n) { s = A58[Number(n % 58n)] + s; n /= 58n; }
    for (const x of b) { if (x === 0) s = '1' + s; else break; }
    return s;
  }
  const P = 2n ** 255n - 19n;
  const mod = (a) => ((a % P) + P) % P;
  function pw(b, e) { let r = 1n; b = mod(b); while (e > 0n) { if (e & 1n) r = r * b % P; b = b * b % P; e >>= 1n; } return r; }
  const D = mod(-121665n * pw(121666n, P - 2n)), I = pw(2n, (P - 1n) / 4n);
  function onCurve(h) {
    let y = 0n; for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(h[i]);
    const sign = y >> 255n; y &= (1n << 255n) - 1n; if (y >= P) return false;
    const xx = mod((y * y - 1n) * pw(D * y * y + 1n, P - 2n));
    let x = pw(xx, (P + 3n) / 8n);
    if (mod(x * x - xx) !== 0n) x = x * I % P;
    if (mod(x * x - xx) !== 0n) return false;
    if (x === 0n && sign) return false;
    return true;
  }
  async function pda(seeds, program) {
    const pid = b58d(program), tail = new TextEncoder().encode('ProgramDerivedAddress');
    for (let bump = 255; bump >= 0; bump--) {
      const parts = [...seeds, Uint8Array.from([bump]), pid, tail];
      const buf = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let o = 0;
      for (const p of parts) { buf.set(p, o); o += p.length; }
      const h = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
      if (!onCurve(h)) return b58e(h);
    }
    throw new Error('no pda');
  }
  const PUMP = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
  const bondingCurve = (mint) => pda([new TextEncoder().encode('bonding-curve'), b58d(mint)], PUMP);

  const keyStr = (k) => (typeof k === 'string' ? k : k.pubkey);
  function tokDelta(meta, mint, owner) {
    let d = 0;
    for (const b of meta.preTokenBalances || []) if (b.mint === mint && b.owner === owner) d -= Number(b.uiTokenAmount.uiAmount || 0);
    for (const b of meta.postTokenBalances || []) if (b.mint === mint && b.owner === owner) d += Number(b.uiTokenAmount.uiAmount || 0);
    return d;
  }

  // Wallet age at launch. Public nodes keep only a few days of history, so the oldest VISIBLE transaction is trusted as the
  // wallet's birth only if the wallet had 0 SOL just before it (account creation). Otherwise the wallet is older: unknown age.
  async function walletInfo(w, t0) {
    const r = await rpc('getSignaturesForAddress', [w, { limit: 1000 }]);
    if (!r.length || r.length >= 1000) return { n: r.length, ageH: null };
    const oldest = r[r.length - 1];
    const tx = await rpc('getTransaction', [oldest.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]);
    if (!tx || !tx.meta) return { n: r.length, ageH: null };
    const i = tx.transaction.message.accountKeys.map(keyStr).indexOf(w);
    const born = i >= 0 && tx.meta.preBalances[i] === 0;
    return { n: r.length, ageH: born && oldest.blockTime ? (t0 - oldest.blockTime) / 3600 : null, born };
  }

  async function scan(mint, log = () => {}) {
    log('Reading the launch history…');
    const bc = await bondingCurve(mint);
    const h = await history(bc, 15, (n) => log('Reading the launch history… ' + n + ' curve transactions'));
    if (!h.complete) return { error: 'Too many bonding-curve transactions (> 15,000): try a more recent launch.' };
    const early = h.sigs.filter((s) => !s.err).reverse().slice(0, 60);
    if (!early.length) return { error: 'No transaction found for this address.' };
    let t0 = null, slot0 = null, creator = null, devSol = 0;
    const buys = {}, inSlot0 = {}; let slot0Others = 0, txs = 0;
    for (const s of early) {
      if (t0 !== null && (s.blockTime || t0) - t0 > 5) break;
      log('Reading the first seconds… ' + (++txs));
      const tx = await rpc('getTransaction', [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]);
      if (!tx || !tx.meta) continue;
      const keys = tx.transaction.message.accountKeys.map(keyStr), payer = keys[0];
      if (creator === null) {
        if (!(tx.meta.logMessages || []).some((l) => /Instruction: Create(V2)?$/.test(l))) continue;
        creator = payer; t0 = tx.blockTime; slot0 = tx.slot;
      }
      const d = tokDelta(tx.meta, mint, payer);
      if (d <= 0) continue;
      const sol = (tx.meta.preBalances[0] - tx.meta.postBalances[0]) / 1e9;
      if (payer === creator) { devSol += sol; continue; }
      buys[payer] = (buys[payer] || 0) + sol;
      if (tx.slot === slot0) { slot0Others += sol; inSlot0[payer] = (inSlot0[payer] || 0) + sol; }
    }
    if (creator === null) return { error: 'This does not look like a pump.fun launch (no creation found).' };
    const top = Object.entries(buys).sort((a, b) => b[1] - a[1]).slice(0, 5);
    const out = [];
    for (const [w, sol] of top) {
      if (sol < 1) { out.push({ w, sol }); continue; }
      log('Checking wallet ' + w.slice(0, 4) + '…');
      const info = await walletInfo(w, t0);
      out.push({ w, sol, n: info.n, ageH: info.ageH, fresh: info.ageH !== null && info.ageH < 48 });
    }
    const total5 = Object.values(buys).reduce((a, b) => a + b, 0);
    const fresh = out.filter((b) => b.fresh).reduce((a, b) => a + b.sol, 0);
    const big = out.filter((b) => b.sol >= 1).reduce((a, b) => a + b.sol, 0);
    for (const b of out) b.slot0 = inSlot0[b.w] || 0;
    let verdict, level;
    if (fresh >= 3 || (big >= 3 && fresh / Math.max(big, 1e-9) >= 0.4)) { level = 'red'; verdict = 'Insider-like start: ' + fresh.toFixed(1) + ' SOL bought in the first 5 seconds by wallets created less than 48 h before.'; }
    else if (big >= 6 || slot0Others >= 1) { level = 'amber'; verdict = 'Big early buys (' + big.toFixed(1) + ' SOL in 5 s' + (slot0Others >= 1 ? ', ' + slot0Others.toFixed(1) + ' SOL in the creation block' : '') + ') by older wallets: likely fast snipers, not obviously insiders.'; }
    else { level = 'green'; verdict = 'Clean start: no big hidden buys in the first 5 seconds.'; }
    return { mint, creator, t0, devSol, slot0Others, total5, buyers5: Object.keys(buys).length, top: out, fresh, big, level, verdict };
  }
  return { scan, rpc, pda, bondingCurve, b58d, b58e };
})();
if (typeof module !== 'undefined') module.exports = XRAY;
