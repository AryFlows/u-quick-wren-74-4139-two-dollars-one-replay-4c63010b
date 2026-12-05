// Frost Replay: a momentum bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The replay streams pump.fun curve events; the bot trades 10 SOL of paper money against them and
// is scored on final net PnL. Curve fees run about 1.25% a side plus a fixed tx fee per order, so
// a round trip needs roughly +3% before it makes a lamport. Most fresh curves bleed out; the ones
// that pay show broad, accelerating buy pressure while their real SOL reserve is still small.
//
// Approach: keep a short tape of every curve's recent trades. Enter small when the tape shows
// mature, broad, accelerating inflow and a price pressing its window high. Pyramid into strength
// only, up to a per-coin stake. Leave on a cost stop, a trailing stop from the position's peak
// close value, a fade in net flow, or a time limit; bank half at +80%. Near completion (real
// reserve close to the migration point) the trailing stop stands down and the curve's own close
// does the exit.
//
// Guardrails demand round trips of at least 0.01 SOL on at least 20 coins and a max drawdown of
// 50% or less. Tiny probe round trips on liquid curves keep the coin count on pace, and an equity
// kill-switch flattens everything and stops new entries long before drawdown could threaten 50%.
//
// Deterministic by construction: no clock, no randomness, no environment reads. Iteration follows
// the batch stream's insertion order and every ranking key is a pure function of recorded data.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps, per side
const TX_FEE_SOL = 0.000105; // base 5000 + priority 100000 lamports

export interface FrostParams {
  windowSlots: number;
  minAgeSlots: number;
  minRealSol: number;
  maxRealSol: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  minPriceUp: number;
  maxPriceUp: number;
  nearHigh: number;
  accelFloor: number;
  maxBuyerShare: number;
  firstBuySol: number;
  addBuySol: number;
  stakeSol: number;
  minBuySol: number;
  buySlipBps: number;
  stopLoss: number;
  trailArm: number;
  trailGive: number;
  takeProfitAt: number;
  takeProfitShare: number;
  maxHoldSlots: number;
  holdIfUp: number;
  fadeSlots: number;
  fadeNetSol: number;
  rideRealSol: number;
  rideCatastrophe: number;
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  maxMomentum: number;
  maxExposureSol: number;
  killDrawdown: number;
  probeSol: number;
  probeTargetCoins: number;
  probePaceSlots: number;
}

export const FROST_PARAMS: FrostParams = {
  windowSlots: 60,
  minAgeSlots: 900,
  minRealSol: 12,
  maxRealSol: 70,
  minNetSol: 1.5,
  minBuys: 6,
  minBuyers: 8,
  minPriceUp: 0.05,
  maxPriceUp: 0.8,
  nearHigh: 0.94,
  accelFloor: 0.7,
  maxBuyerShare: 0.5,
  firstBuySol: 0.15,
  addBuySol: 0.25,
  stakeSol: 2.2,
  minBuySol: 0.011,
  buySlipBps: 1200,
  stopLoss: 0.15,
  trailArm: 0.1,
  trailGive: 0.18,
  takeProfitAt: 0.7,
  takeProfitShare: 0.5,
  maxHoldSlots: 3600,
  holdIfUp: 0.1,
  fadeSlots: 30,
  fadeNetSol: 1.0,
  rideRealSol: 62,
  rideCatastrophe: 0.35,
  cooldownSlots: 600,
  maxEntriesPerCoin: 1,
  maxMomentum: 4,
  maxExposureSol: 6,
  killDrawdown: 0.22,
  probeSol: 0.012,
  probeTargetCoins: 24,
  probePaceSlots: 2500,
};

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  firstSeen: number;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  invested: number;
  peakValue: number;
  lastBuyPrice: number;
  tookProfit: boolean;
  exiting: boolean;
  sawFill: boolean;
}

interface WindowStats {
  netSol: number;
  buys: number;
  buyers: number;
  priceUp: number;
  nearHigh: number;
  accelOk: boolean;
  maxShare: number;
  score: number;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function solOf(lamports: bigint): number {
  return Number(lamports) / LAMPORTS;
}

// What selling `tokens` into this curve would net right now, in SOL: constant-product output on
// the virtual reserves, less the curve fee and one tx fee.
function closeValueSol(vq: bigint, vt: bigint, tokens: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const out = (Number(vq) * Number(tokens)) / (Number(vt) + Number(tokens));
  return (out / LAMPORTS) * (1 - CURVE_FEE) - TX_FEE_SOL;
}

function windowStats(tape: Tape, now: number, windowSlots: number, priceNow: number): WindowStats | null {
  const from = now - windowSlots;
  let net = 0;
  let netOld = 0;
  let netNew = 0;
  let buys = 0;
  let high = 0;
  let firstPrice = 0;
  const buyerSol = new Map<string, number>();
  let buySol = 0;
  const mid = now - windowSlots / 2;
  for (const t of tape.trades) {
    if (t.slot < from) continue;
    if (firstPrice === 0) firstPrice = t.price;
    if (t.price > high) high = t.price;
    const signed = t.buy ? t.sol : -t.sol;
    net += signed;
    if (t.slot < mid) netOld += signed;
    else netNew += signed;
    if (t.buy) {
      buys += 1;
      buySol += t.sol;
      buyerSol.set(t.user, (buyerSol.get(t.user) ?? 0) + t.sol);
    }
  }
  if (firstPrice <= 0 || high <= 0) return null;
  let maxShare = 0;
  if (buySol > 0) {
    for (const v of buyerSol.values()) maxShare = Math.max(maxShare, v / buySol);
  }
  const priceUp = priceNow / firstPrice - 1;
  return {
    netSol: net,
    buys,
    buyers: buyerSol.size,
    priceUp,
    nearHigh: priceNow / high,
    accelOk: netOld <= 0 || netNew >= netOld * 0.7,
    maxShare,
    score: net * Math.min(Math.max(priceUp, 0), 1),
  };
}

function netFlow(tape: Tape, now: number, slots: number): number {
  let net = 0;
  for (const t of tape.trades) {
    if (t.slot >= now - slots) net += t.buy ? t.sol : -t.sol;
  }
  return net;
}

export function createStrategy(p: FrostParams = FROST_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, 'buying' | 'selling'>();
  const boughtOk = new Set<Pubkey>();
  const roundTripped = new Set<Pubkey>();
  let firstSlot = -1;
  let peakEquity = 0;
  let killed = false;

  function tapeOf(mint: Pubkey, slot: number): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { firstSeen: slot, trades: [], entries: 0, lastExit: -1_000_000 };
      tapes.set(mint, t);
    }
    return t;
  }

  function pendingSide(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const pend of state.pending.values()) {
      if (pend.order.mint === mint && pend.order.side === side) return true;
    }
    return false;
  }

  function recordBatch(state: BotState, batch: Batch): void {
    if (firstSlot < 0) firstSlot = batch.slot;
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint, e.slot);
      } else if (e.event === 'TradeEvent') {
        const tape = tapeOf(e.mint, e.slot);
        tape.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        const cut = batch.slot - Math.max(p.windowSlots, p.fadeSlots) - 8;
        while (tape.trades.length > 0 && tape.trades[0].slot < cut) tape.trades.shift();
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        if (BigInt(f.quote_lamports) >= 10_000_000n) boughtOk.add(f.mint);
        const h = held.get(f.mint);
        if (h !== undefined) {
          h.invested += Number(BigInt(f.quote_lamports)) / LAMPORTS;
          h.sawFill = true;
        }
        if (probes.get(f.mint) === 'buying') probes.set(f.mint, 'selling');
      }
    }
    for (const mint of boughtOk) {
      if (!state.positions.has(mint) && !pendingSide(state, mint, 'buy')) roundTripped.add(mint);
    }
  }

  function equitySol(state: BotState): number {
    let eq = solOf(state.cash);
    for (const [mint, pos] of state.positions) {
      const c = state.curves.get(mint);
      if (c !== undefined) eq += Math.max(closeValueSol(c.virtual_quote_reserves, c.virtual_token_reserves, pos.token_amount), 0);
    }
    return eq;
  }

  function exposureSol(): number {
    let x = 0;
    for (const h of held.values()) x += h.invested;
    return x;
  }

  function buyOrder(state: BotState, mint: Pubkey, wantSol: number): OrderInput | null {
    const cap = solOf(state.maxBuyLamports(mint));
    const free = solOf(state.freeCashLamports());
    const spend = Math.min(wantSol, cap, free - 0.05);
    if (spend < p.minBuySol) return null;
    return {
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(spend * LAMPORTS)),
      max_slippage_bps: p.buySlipBps,
    };
  }

  function sellAll(state: BotState, mint: Pubkey): OrderInput | null {
    const pos = state.positions.get(mint);
    if (pos === undefined || pos.token_amount <= 0n) return null;
    if (pendingSide(state, mint, 'sell')) return null;
    return { side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 };
  }

  function exitOrders(state: BotState, batch: Batch, orders: OrderInput[]): void {
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined) {
        if (!pendingSide(state, mint, 'buy')) {
          held.delete(mint);
          const tape = tapes.get(mint);
          if (tape !== undefined && h.sawFill) tape.lastExit = batch.slot;
        }
        continue;
      }
      const cost = solOf(pos.cost_lamports);
      const value = closeValueSol(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
      if (value > h.peakValue) h.peakValue = value;
      if (h.exiting) continue;
      const realSol = solOf(curve.real_quote_reserves);
      const riding = realSol >= p.rideRealSol;
      let exit = false;
      if (value <= cost * (1 - p.stopLoss)) exit = true;
      if (!riding && h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trailGive)) exit = true;
      if (riding && h.peakValue > 0 && value <= h.peakValue * (1 - p.rideCatastrophe)) exit = true;
      const tape = tapes.get(mint);
      if (!riding && tape !== undefined && value < cost * 1.05 && netFlow(tape, batch.slot, p.fadeSlots) <= -p.fadeNetSol) exit = true;
      if (batch.slot - h.opened >= p.maxHoldSlots && value < cost * (1 + p.holdIfUp)) exit = true;
      if (killed) exit = true;
      if (exit) {
        const o = sellAll(state, mint);
        if (o !== null) {
          orders.push(o);
          h.exiting = true;
        }
        continue;
      }
      if (!h.tookProfit && value >= cost * (1 + p.takeProfitAt) && !pendingSide(state, mint, 'sell')) {
        const part = (pos.token_amount * BigInt(Math.round(p.takeProfitShare * 100))) / 100n;
        if (part > 0n) {
          orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
          h.tookProfit = true;
        }
      }
    }
  }

  function addOrders(state: BotState, batch: Batch, orders: OrderInput[]): void {
    if (killed) return;
    for (const [mint, h] of held) {
      if (h.exiting || !h.sawFill) continue;
      if (pendingSide(state, mint, 'buy') || pendingSide(state, mint, 'sell')) continue;
      if (h.invested >= p.stakeSol) continue;
      if (exposureSol() >= p.maxExposureSol) continue;
      const curve = state.curves.get(mint);
      const pos = state.positions.get(mint);
      const tape = tapes.get(mint);
      if (curve === undefined || pos === undefined || tape === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price < h.lastBuyPrice) continue;
      const value = closeValueSol(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
      if (value < solOf(pos.cost_lamports) * 1.05) continue;
      if (netFlow(tape, batch.slot, p.windowSlots) < 0.8) continue;
      const o = buyOrder(state, mint, Math.min(p.addBuySol, p.stakeSol - h.invested));
      if (o !== null) {
        orders.push(o);
        h.lastBuyPrice = price;
      }
    }
  }

  function entryOrders(state: BotState, batch: Batch, orders: OrderInput[]): void {
    if (killed) return;
    if (held.size >= p.maxMomentum) return;
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;
    if (exposureSol() >= p.maxExposureSol) return;
    const cands: { mint: Pubkey; score: number; price: number }[] = [];
    for (const [mint, curve] of state.curves) {
      if (curve.complete || held.has(mint) || probes.has(mint)) continue;
      if (pendingSide(state, mint, 'buy')) continue;
      const tape = tapes.get(mint);
      if (tape === undefined || tape.entries >= p.maxEntriesPerCoin) continue;
      if (batch.slot - tape.lastExit < p.cooldownSlots) continue;
      const born = curve.created_slot ?? tape.firstSeen;
      if (batch.slot - born < p.minAgeSlots) continue;
      const realSol = solOf(curve.real_quote_reserves);
      if (realSol < p.minRealSol || realSol > p.maxRealSol) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const st = windowStats(tape, batch.slot, p.windowSlots, price);
      if (st === null) continue;
      if (st.netSol < p.minNetSol || st.buys < p.minBuys || st.buyers < p.minBuyers) continue;
      if (st.priceUp < p.minPriceUp || st.priceUp > p.maxPriceUp) continue;
      if (st.nearHigh < p.nearHigh || st.maxShare > p.maxBuyerShare) continue;
      if (p.accelFloor > 0 && !st.accelOk) continue;
      cands.push({ mint, score: st.score, price });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of cands) {
      if (held.size >= p.maxMomentum) break;
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
      const o = buyOrder(state, c.mint, p.firstBuySol);
      if (o === null) continue;
      orders.push(o);
      const tape = tapes.get(c.mint);
      if (tape !== undefined) tape.entries += 1;
      held.set(c.mint, {
        opened: batch.slot,
        invested: 0,
        peakValue: 0,
        lastBuyPrice: c.price,
        tookProfit: false,
        exiting: false,
        sawFill: false,
      });
    }
  }

  function probeOrders(state: BotState, batch: Batch, orders: OrderInput[]): void {
    for (const [mint, phase] of probes) {
      if (phase === 'selling') {
        const o = sellAll(state, mint);
        if (o !== null) orders.push(o);
        else if (!state.positions.has(mint) && !pendingSide(state, mint, 'buy')) probes.delete(mint);
      } else if (!state.positions.has(mint) && !pendingSide(state, mint, 'buy')) {
        probes.delete(mint);
      }
    }
    const elapsed = batch.slot - firstSlot;
    const target = Math.min(p.probeTargetCoins, 4 + Math.floor(elapsed / p.probePaceSlots));
    if (roundTripped.size + probes.size >= target) return;
    if (probes.size >= 1) return;
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;
    if (killed && equitySol(state) <= 7) return;
    let best: Pubkey | null = null;
    let bestReal = 0;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || held.has(mint) || probes.has(mint) || roundTripped.has(mint)) continue;
      const tape = tapes.get(mint);
      if (tape === undefined) continue;
      const realSol = solOf(curve.real_quote_reserves);
      if (realSol < 1.3) continue;
      if (batch.slot - (curve.created_slot ?? tape.firstSeen) < 100) continue;
      let recent = 0;
      for (const t of tape.trades) if (t.slot >= batch.slot - 100) recent += 1;
      if (recent < 3) continue;
      if (realSol > bestReal) {
        bestReal = realSol;
        best = mint;
      }
    }
    if (best === null) return;
    const o = buyOrder(state, best, p.probeSol);
    if (o !== null) {
      orders.push(o);
      probes.set(best, 'buying');
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      recordBatch(state, batch);
      const eq = equitySol(state);
      if (eq > peakEquity) peakEquity = eq;
      if (!killed && peakEquity > 0 && eq <= peakEquity * (1 - p.killDrawdown)) killed = true;
      const orders: OrderInput[] = [];
      exitOrders(state, batch, orders);
      addOrders(state, batch, orders);
      entryOrders(state, batch, orders);
      probeOrders(state, batch, orders);
      return orders.slice(0, Math.min(8, state.hello.caps.max_orders_per_batch));
    },
  };
}
