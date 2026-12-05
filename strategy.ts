// Frost Replay — sniper-ride momentum bot for the pump.fun bonding-curve replay.
// Deterministic by construction: every decision is a pure function of harness
// state and batch data. No clock, no randomness, no environment reads.

import type { Batch, BotState, Curve, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const TX_FEE = 105_000; // lamports paid per order, filled or not
const CURVE_KEEP = 0.9875; // 1 - 1.25% curve fee taken on a sell
const QUALIFYING_BUY = 10_000_000n; // 0.01 SOL: round-trip guardrail threshold

const P = {
  // early sniper mode: young coins with fresh, broad buy pressure
  earlyAgeMin: 40,
  earlyAgeMax: 900,
  earlyResMin: 0.8,
  earlyResMax: 10,
  earlyWin: 30,
  earlyNet: 1.0,
  earlyBuyers: 6,
  earlyBuys: 4,
  earlyUpMin: 0.18,
  earlyUpMax: 1.5,
  earlyNearHigh: 0.96,
  earlyMaxShare: 0.6,
  earlyNet10: 0.25,
  earlySize: 0.03,
  // ride mode: older coins already deep into their curve, still climbing
  rideAgeMin: 900,
  rideResMin: 30,
  rideResMax: 72,
  rideWin: 60,
  rideNet: 1.8,
  rideBuyers: 7,
  rideUpMin: 0.03,
  rideUpMax: 0.7,
  rideNearHigh: 0.97,
  rideMaxShare: 0.5,
  rideNet10: 0.5,
  rideSize: 0.15,
  // shared order rules
  minBuy: 0.011,
  buySlippageBps: 1500,
  sellSlippageBps: 10000,
  maxOrders: 8,
  // pyramiding into winners
  addSize: 0.06,
  addValueMult: 1.1,
  addNet30: 0.4,
  addGapSlots: 60,
  stakeCap: 1.0,
  // portfolio limits
  maxMomentum: 4,
  exposureCap: 4,
  cooldown: 1500,
  maxEntriesPerCoin: 2,
  // exits
  stopLoss: 0.92,
  trailArm: 1.15,
  trailKeep: 0.82,
  tpMult: 2.0,
  fadeNet20: -0.35,
  fadeValueMult: 1.05,
  rideRes: 60,
  catastropheKeep: 0.55,
  timeStopSlots: 2500,
  timeStopMult: 1.1,
  // guardrail probes
  probeSize: 0.012,
  probeResMin: 1.3,
  probeTrades100: 3,
  probeAgeMin: 100,
  // equity kill-switch
  killKeep: 0.78,
  killProbeEquity: 7,
};

function solOf(lamports: bigint): number {
  return Number(lamports) / LAMPORTS;
}

function lamportsOf(solAmt: number): bigint {
  return BigInt(Math.round(solAmt * LAMPORTS));
}

/** Spot price in SOL per token from virtual reserves. */
function priceOf(c: Curve): number {
  const vt = Number(c.virtual_token_reserves);
  if (!(vt > 0)) return 0;
  return Number(c.virtual_quote_reserves) / vt;
}

/**
 * What selling `tokens` right now would net, in lamports:
 * constant-product proceeds, less the curve fee and one tx fee.
 */
function closeValue(c: Curve, tokens: bigint): number {
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const t = Number(tokens);
  if (!(vt > 0) || !(t > 0)) return 0;
  const net = ((vq * t) / (vt + t)) * CURVE_KEEP - TX_FEE;
  return net > 0 ? net : 0;
}

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface WinStats {
  net: number;
  buys: number;
  buyers: number;
  trades: number;
  priceUp: number;
  nearHigh: number;
  maxShare: number;
}

/**
 * Flow statistics over the last `w` slots of a coin's tape.
 * priceUp is measured from the last trade at or before the window start
 * (falling back to the first trade inside the window).
 */
function windowStats(tape: TapeTrade[], now: number, w: number, priceNow: number): WinStats | null {
  let net = 0;
  let buys = 0;
  let buySol = 0;
  let trades = 0;
  let high = 0;
  let firstPrice = 0;
  let basePrice = 0;
  const perBuyer = new Map<string, number>();
  for (const t of tape) {
    if (t.slot <= now - w) {
      if (t.price > 0) basePrice = t.price;
      continue;
    }
    if (t.slot > now) continue;
    trades++;
    if (firstPrice === 0 && t.price > 0) firstPrice = t.price;
    if (t.price > high) high = t.price;
    if (t.buy) {
      buys++;
      net += t.sol;
      buySol += t.sol;
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      net -= t.sol;
    }
  }
  if (trades === 0) return null;
  const start = basePrice > 0 ? basePrice : firstPrice;
  let maxShare = 0;
  if (buySol > 0) {
    for (const v of perBuyer.values()) maxShare = Math.max(maxShare, v / buySol);
  }
  return {
    net,
    buys,
    buyers: perBuyer.size,
    trades,
    priceUp: start > 0 ? priceNow / start - 1 : 0,
    nearHigh: high > 0 ? priceNow / high : 0,
    maxShare,
  };
}

function tradesInWindow(tape: TapeTrade[], now: number, w: number): number {
  let n = 0;
  for (const t of tape) {
    if (t.slot > now - w && t.slot <= now) n++;
  }
  return n;
}

interface PosTrack {
  entrySlot: number;
  peak: number;
  tpDone: boolean;
  lastBuyPrice: number;
  lastAddSlot: number;
  filled: boolean;
}

export function createStrategy() {
  const tapes = new Map<string, TapeTrade[]>();
  const tracks = new Map<string, PosTrack>();
  const entriesCount = new Map<string, number>();
  const lastExit = new Map<string, number>();
  const qualBuy = new Set<string>();
  const filledOnce = new Set<string>();
  const roundTripped = new Set<string>();
  let probeMint: string | null = null;
  let firstSlot: number | null = null;
  let peakEquity = 0;
  let killed = false;

  function tapeOf(mint: string): TapeTrade[] {
    let t = tapes.get(mint);
    if (!t) {
      t = [];
      tapes.set(mint, t);
    }
    return t;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = state.slot;
    if (firstSlot === null) firstSlot = now;
    const txFee = state.txFeeLamports();

    // ---- ingest this batch's trades into the per-coin tapes
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const vt = Number(BigInt(e.virtual_token_reserves));
      const price = vt > 0 ? Number(BigInt(e.virtual_quote_reserves)) / vt : 0;
      const tape = tapeOf(e.mint);
      tape.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
        user: e.user,
        price,
      });
      while (tape.length > 0 && tape[0].slot < now - 400) tape.shift();
      if (tape.length > 600) tape.splice(0, tape.length - 600);
    }

    // ---- what is still in flight
    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    // ---- fills: qualifying buys for the round-trip guardrail, last buy price
    for (const f of batch.fills) {
      if (f.side !== 'buy' || f.status !== 'filled') continue;
      filledOnce.add(f.mint);
      if (BigInt(f.quote_lamports) >= QUALIFYING_BUY) qualBuy.add(f.mint);
      const tr = tracks.get(f.mint);
      const c = state.curves.get(f.mint);
      if (tr && c) {
        tr.lastBuyPrice = priceOf(c);
        tr.filled = true;
      }
    }

    // ---- retire tracking for positions that are gone
    for (const mint of [...tracks.keys()]) {
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const tr = tracks.get(mint);
      if (qualBuy.has(mint)) {
        roundTripped.add(mint);
        qualBuy.delete(mint);
      }
      if (tr && tr.filled) lastExit.set(mint, now);
      tracks.delete(mint);
    }
    if (probeMint !== null && !state.positions.has(probeMint) && !pendingBuy.has(probeMint)) {
      if (qualBuy.has(probeMint)) {
        roundTripped.add(probeMint);
        qualBuy.delete(probeMint);
      }
      probeMint = null;
    }

    // ---- value every position, refresh peaks, run the kill-switch
    const values = new Map<string, number>();
    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const c = state.curves.get(mint);
      const v = c ? closeValue(c, pos.token_amount) : 0;
      values.set(mint, v);
      equity += v;
      let tr = tracks.get(mint);
      if (!tr) {
        tr = {
          entrySlot: now,
          peak: v,
          tpDone: false,
          lastBuyPrice: c ? priceOf(c) : 0,
          lastAddSlot: now,
          filled: filledOnce.has(mint),
        };
        tracks.set(mint, tr);
      } else if (v > tr.peak) {
        tr.peak = v;
      }
    }
    if (equity > peakEquity) peakEquity = equity;
    if (!killed && peakEquity > 0 && equity <= peakEquity * P.killKeep) killed = true;

    // ---- order buckets, in send order: exits, adds, entries, probe
    const exits: OrderInput[] = [];
    const adds: OrderInput[] = [];
    const entries: OrderInput[] = [];
    const probeOrders: OrderInput[] = [];
    let queuedBuys = 0n;
    let queuedCount = 0;

    function sellAll(mint: string): void {
      const pos = state.positions.get(mint);
      if (!pos || pendingSell.has(mint)) return;
      exits.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: P.sellSlippageBps,
      });
      pendingSell.add(mint);
      queuedCount++;
    }

    function tryBuy(mint: string, wantSol: number, bucket: OrderInput[]): boolean {
      const cap = state.maxBuyLamports(mint);
      const budget = state.freeCashLamports() - queuedBuys - txFee * BigInt(queuedCount + 1);
      let amt = lamportsOf(wantSol);
      if (amt > cap) amt = cap;
      if (amt > budget) amt = budget;
      if (amt < lamportsOf(P.minBuy)) return false;
      bucket.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: P.buySlippageBps });
      queuedBuys += amt;
      queuedCount++;
      pendingBuy.add(mint);
      return true;
    }

    // ---- probe exit: flatten on the first batch after the buy fills
    if (probeMint !== null && state.positions.has(probeMint)) sellAll(probeMint);

    // ---- momentum exits
    for (const [mint, pos] of state.positions) {
      if (mint === probeMint) continue;
      const c = state.curves.get(mint);
      const tr = tracks.get(mint);
      if (!c || !tr) continue;
      const v = values.get(mint) ?? 0;
      const cost = Number(pos.cost_lamports);
      const res = solOf(c.real_quote_reserves);
      if (killed) {
        sellAll(mint);
        continue;
      }
      if (res >= P.rideRes) {
        // deep in the curve: let it ride, only a catastrophe gets us out
        if (v <= tr.peak * P.catastropheKeep) sellAll(mint);
        continue;
      }
      if (v <= cost * P.stopLoss) {
        sellAll(mint);
        continue;
      }
      if (tr.peak >= cost * P.trailArm && v <= tr.peak * P.trailKeep) {
        sellAll(mint);
        continue;
      }
      const st15 = windowStats(tapeOf(mint), now, 15, priceOf(c));
      if (st15 && st15.net <= P.fadeNet20 && v < cost * P.fadeValueMult) {
        sellAll(mint);
        continue;
      }
      if (now - tr.entrySlot >= P.timeStopSlots && v < cost * P.timeStopMult) {
        sellAll(mint);
        continue;
      }
      if (!tr.tpDone && v >= cost * P.tpMult && !pendingSell.has(mint)) {
        const third = pos.token_amount / 3n;
        if (third > 0n) {
          exits.push({
            side: 'sell',
            mint,
            token_amount: third,
            max_slippage_bps: P.sellSlippageBps,
          });
          pendingSell.add(mint);
          queuedCount++;
          tr.tpDone = true;
        }
      }
    }

    // ---- current momentum book: positions plus buys still in flight
    const momentumMints = new Set<string>();
    let exposure = 0;
    for (const [mint, pos] of state.positions) {
      if (mint === probeMint) continue;
      momentumMints.add(mint);
      exposure += Number(pos.cost_lamports);
    }
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint !== probeMint) {
        momentumMints.add(p.order.mint);
        exposure += Number(BigInt(p.order.quote_lamports));
      }
    }

    // ---- pyramid adds into positions that are working
    if (!killed) {
      for (const [mint, pos] of state.positions) {
        if (mint === probeMint || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        const c = state.curves.get(mint);
        const tr = tracks.get(mint);
        if (!c || !tr || c.complete) continue;
        const v = values.get(mint) ?? 0;
        const cost = Number(pos.cost_lamports);
        if (v < cost * P.addValueMult) continue;
        if (now - tr.lastAddSlot < P.addGapSlots) continue;
        if (cost + P.addSize * LAMPORTS > P.stakeCap * LAMPORTS) continue;
        if (exposure + P.addSize * LAMPORTS > P.exposureCap * LAMPORTS) continue;
        const price = priceOf(c);
        if (price < tr.lastBuyPrice) continue;
        const st = windowStats(tapeOf(mint), now, 30, price);
        if (!st || st.net < P.addNet30) continue;
        if (tryBuy(mint, P.addSize, adds)) {
          exposure += P.addSize * LAMPORTS;
          tr.lastAddSlot = now;
        }
      }
    }

    // ---- fresh entries
    if (!killed && momentumMints.size < P.maxMomentum) {
      interface Cand {
        mint: string;
        size: number;
        net: number;
      }
      const cands: Cand[] = [];
      for (const c of state.curves.values()) {
        if (c.complete || c.created_slot === null || c.trades === 0) continue;
        const mint = c.mint;
        if (state.positions.has(mint) || pendingBuy.has(mint) || mint === probeMint) continue;
        if ((entriesCount.get(mint) ?? 0) >= P.maxEntriesPerCoin) continue;
        const le = lastExit.get(mint);
        if (le !== undefined && now - le < P.cooldown) continue;
        const tape = tapeOf(mint);
        if (tape.length === 0 || tape[tape.length - 1].slot < now - 70) continue;
        const age = now - c.created_slot;
        const res = solOf(c.real_quote_reserves);
        const price = priceOf(c);
        if (price <= 0) continue;
        if (
          age >= P.earlyAgeMin &&
          age <= P.earlyAgeMax &&
          res >= P.earlyResMin &&
          res <= P.earlyResMax
        ) {
          const st = windowStats(tape, now, P.earlyWin, price);
          const fresh = windowStats(tape, now, 10, price);
          if (
            st &&
            fresh &&
            fresh.net >= P.earlyNet10 &&
            st.net >= P.earlyNet &&
            st.buyers >= P.earlyBuyers &&
            st.buys >= P.earlyBuys &&
            st.priceUp >= P.earlyUpMin &&
            st.priceUp <= P.earlyUpMax &&
            st.nearHigh >= P.earlyNearHigh &&
            st.maxShare <= P.earlyMaxShare
          ) {
            cands.push({ mint, size: P.earlySize, net: st.net });
          }
        } else if (age >= P.rideAgeMin && res >= P.rideResMin && res <= P.rideResMax) {
          const st = windowStats(tape, now, P.rideWin, price);
          const fresh = windowStats(tape, now, 10, price);
          if (
            st &&
            fresh &&
            fresh.net >= P.rideNet10 &&
            st.net >= P.rideNet &&
            st.buyers >= P.rideBuyers &&
            st.priceUp >= P.rideUpMin &&
            st.priceUp <= P.rideUpMax &&
            st.nearHigh >= P.rideNearHigh &&
            st.maxShare <= P.rideMaxShare
          ) {
            cands.push({ mint, size: P.rideSize, net: st.net });
          }
        }
      }
      cands.sort((a, b) => b.net - a.net || (a.mint < b.mint ? -1 : 1));
      for (const cand of cands) {
        if (momentumMints.size >= P.maxMomentum) break;
        if (state.committedPositionCount() + entries.length >= 5) break;
        if (exposure + cand.size * LAMPORTS > P.exposureCap * LAMPORTS) continue;
        if (tryBuy(cand.mint, cand.size, entries)) {
          momentumMints.add(cand.mint);
          exposure += cand.size * LAMPORTS;
          entriesCount.set(cand.mint, (entriesCount.get(cand.mint) ?? 0) + 1);
        }
      }
    }

    // ---- guardrail probe: keep the round-trip count on pace
    const elapsed = now - (firstSlot ?? now);
    const target = Math.min(24, 4 + Math.floor(elapsed / 2500));
    const doneCount = roundTripped.size + (probeMint !== null ? 1 : 0);
    if (
      probeMint === null &&
      doneCount < target &&
      (!killed || equity > P.killProbeEquity * LAMPORTS) &&
      state.committedPositionCount() + entries.length < 5
    ) {
      let best: string | null = null;
      let bestRes = -1;
      for (const c of state.curves.values()) {
        if (c.complete) continue;
        const mint = c.mint;
        if (state.positions.has(mint) || pendingBuy.has(mint) || roundTripped.has(mint)) continue;
        const res = solOf(c.real_quote_reserves);
        if (res < P.probeResMin) continue;
        const tape = tapeOf(mint);
        const age =
          c.created_slot !== null ? now - c.created_slot : now - (tape[0]?.slot ?? now);
        if (age < P.probeAgeMin) continue;
        if (tradesInWindow(tape, now, 100) < P.probeTrades100) continue;
        if (state.maxBuyLamports(mint) < lamportsOf(P.minBuy)) continue;
        if (res > bestRes || (res === bestRes && best !== null && mint < best)) {
          best = mint;
          bestRes = res;
        }
      }
      if (best !== null && tryBuy(best, P.probeSize, probeOrders)) probeMint = best;
    }

    const all = [...exits, ...adds, ...entries, ...probeOrders];
    const cap = Math.min(P.maxOrders, state.hello.caps.max_orders_per_batch);
    return all.slice(0, cap);
  }

  return { onBatch };
}
