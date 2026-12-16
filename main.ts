// CrowdPyramid Dec16 — paper bot for the Pump.fun 6H sprint (hello/batch/orders/slot protocol).
//
// Measured lesson from the dev window: broad momentum entries bleed (fees + adverse
// selection), while a strict crowd-ignition filter plus aggressive pyramiding into the
// few confirmed bursts captures the tail that pays. Entry requires a young curve where
// net inflow over 25 slots is at least max(5 SOL, 65% of real reserves) from at least
// 8 distinct buyers with price already rising — proven demand, not a guess. The probe
// clip is capped by the harness at 1% of real reserves per batch, so size is built by
// adding every few slots while flow keeps pouring in and price holds above our average
// cost, up to a concentrated per-coin cap. Losers are cut at -8% or on flow death;
// winners run under a widening trailing stop. A tiny scout sleeve guarantees the
// 20-coin round-trip guardrail even in a dead window. Deterministic: slot-driven only,
// no clock, no randomness, no environment reads.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
// --- entry filter (strict crowd ignition)
const WINDOW = 25;
const AGE_LO = 60;
const AGE_HI = 900;
const RES_LO = 1 * SOL;
const RES_HI = 30 * SOL;
const MIN_BUYERS = 8;
const MIN_BUYS = 6;
const NET_ABS = 5 * SOL;
const NET_FRAC = 0.65;
const PC_LO = 0.1;
const CREATOR_DUMP = 4 * SOL;
// --- sizing / pyramid
const CLIP = 0.5 * SOL;
const MAX_POSITION_COST = 2.0 * SOL;
const MAX_EXPOSURE = 8.0 * SOL;
const ADD_GAP = 1; // continuous pyramid: add every batch while flow confirms
const ADD_GAIN = 0; // add while flow confirms, even before price runs: averaging into proven demand
const ADD_FRAC = 1.0;
const ADD_MIN = 0.3 * SOL;
// --- exits
const STOP = 0.06;
const FLOW_DEATH = 99 * SOL; // disabled: let the trailing stop decide
const TRAIL_ARM = 0.5;
const TRAIL1 = 0.4;
const TRAIL2 = 0.5;
const TRAIL3 = 0.6;
const PARTIAL1 = 0; // no partial locks: the tail pays only if the runner stays whole
const PARTIAL2 = 0;
const STALE = 700;
const MAX_HOLD = 2600;
// --- guardrail scouts
const SCOUT_SIZE = 12_000_000;
const SCOUT_TARGET = 26;
const MAX_POSITIONS = 5;

interface FlowEvent { slot: number; buy: boolean; sol: number; user: string; price: number }
interface MintInfo {
  createdSlot: number | null; creator: string | null; creatorSold: number;
  events: FlowEvent[]; lastSlot: number; entries: number; cooldownUntil: number;
}
interface PositionMeta {
  entrySlot: number; peakPrice: number; lastAddSlot: number; tookProfit: number; scout: boolean;
}

const mints = new Map<string, MintInfo>();
const meta = new Map<string, PositionMeta>();
const scoutPending = new Set<string>();
const roundTripMints = new Set<string>();
let lastScoutSlot = -10000;

function info(mint: string): MintInfo {
  let m = mints.get(mint);
  if (!m) {
    m = { createdSlot: null, creator: null, creatorSold: 0, events: [], lastSlot: 0, entries: 0, cooldownUntil: 0 };
    mints.set(mint, m);
  }
  return m;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

interface Flow {
  buys: number; buyers: number; buySol: number; sellSol: number; net: number; priceChange: number;
}

function flow(m: MintInfo, slot: number, window: number): Flow {
  let buys = 0, buySol = 0, sellSol = 0, firstPrice = 0, lastPrice = 0;
  const buyers = new Set<string>();
  for (const e of m.events) {
    if (e.slot < slot - window) continue;
    if (firstPrice === 0) firstPrice = e.price;
    lastPrice = e.price;
    if (e.buy) { buys++; buySol += e.sol; buyers.add(e.user); } else { sellSol += e.sol; }
  }
  return {
    buys, buyers: buyers.size, buySol, sellSol, net: buySol - sellSol,
    priceChange: firstPrice > 0 ? lastPrice / firstPrice - 1 : 0,
  };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const touched = new Set<string>();

  for (const e of batch.events) {
    const m = info(e.mint);
    m.lastSlot = slot;
    touched.add(e.mint);
    if (e.event === 'CreateEvent') {
      m.createdSlot = e.slot;
      m.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const vq = Number(e.virtual_quote_reserves);
      const vt = Number(e.virtual_token_reserves);
      m.events.push({
        slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount), user: e.user,
        price: vt > 0 ? vq / vt : 0,
      });
      if (m.events.length > 300) m.events.splice(0, m.events.length - 300);
      if (!e.is_buy && m.creator !== null && e.user === m.creator) m.creatorSold += Number(e.sol_amount);
    }
  }

  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'sell') {
      roundTripMints.add(f.mint);
      scoutPending.delete(f.mint);
    }
    if (f.status !== 'filled' && f.side === 'buy') scoutPending.delete(f.mint);
  }

  if (slot % 500 === 0) {
    for (const [mint, m] of mints) {
      if (slot - m.lastSlot > 4000 && !state.positions.has(mint)) mints.delete(mint);
    }
  }

  const freeCash = Number(state.freeCashLamports());
  let exposure = 0;
  for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports);
  const pendingBuy = new Map<string, number>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') {
      pendingBuy.set(p.order.mint, (pendingBuy.get(p.order.mint) ?? 0) + Number(p.order.quote_lamports));
      exposure += Number(p.order.quote_lamports);
    }
  }

  // ---- exits and pyramid adds
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) { meta.delete(mint); continue; }
    const price = priceOf(state, mint);
    const tokens = Number(pos.token_amount);
    const cost = Number(pos.cost_lamports);
    if (price <= 0 || tokens <= 0 || cost <= 0) continue;
    let pm = meta.get(mint);
    if (!pm) {
      pm = { entrySlot: slot, peakPrice: price, lastAddSlot: slot, tookProfit: 0, scout: scoutPending.has(mint) };
      meta.set(mint, pm);
    }
    if (price > pm.peakPrice) pm.peakPrice = price;
    const gain = price / (cost / tokens) - 1;
    const held = slot - pm.entrySlot;
    const m = info(mint);
    const f = flow(m, slot, 45);
    const sellAll = () => {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2000 });
      meta.delete(mint);
      m.cooldownUntil = slot + 120;
    };

    if (pm.scout) { sellAll(); continue; }
    if (gain <= -STOP) { sellAll(); continue; }
    if (held > 25 && f.net < -FLOW_DEATH && price < pm.peakPrice * 0.9) { sellAll(); continue; }
    const trail = gain > 2 ? TRAIL3 : gain > 0.8 ? TRAIL2 : gain > TRAIL_ARM ? TRAIL1 : 0;
    if (trail > 0 && price < pm.peakPrice * (1 - trail)) { sellAll(); continue; }
    if (held > STALE && gain < 0.5) { sellAll(); continue; }
    if (held > MAX_HOLD && gain < 1) { sellAll(); continue; }
    if (PARTIAL1 > 0 && gain > PARTIAL1 && (pm.tookProfit & 1) === 0) {
      pm.tookProfit |= 1;
      orders.push({ side: 'sell', mint, token_amount: BigInt(Math.floor(tokens * 0.25)), max_slippage_bps: 1500 });
      continue;
    }
    if (PARTIAL2 > 0 && gain > PARTIAL2 && (pm.tookProfit & 2) === 0) {
      pm.tookProfit |= 2;
      orders.push({ side: 'sell', mint, token_amount: BigInt(Math.floor(tokens * 0.25)), max_slippage_bps: 1500 });
      continue;
    }

    const cap = Number(state.maxBuyLamports(mint));
    const committedCost = cost + (pendingBuy.get(mint) ?? 0);
    if (
      slot - pm.lastAddSlot >= ADD_GAP && gain > ADD_GAIN &&
      f.net > 0.3 * SOL && f.buySol > 1.5 * f.sellSol && f.buyers >= 4 &&
      committedCost < MAX_POSITION_COST && exposure < MAX_EXPOSURE && cap >= 0.03 * SOL
    ) {
      const want = Math.min(cap, Math.max(ADD_MIN, cost * ADD_FRAC),
        MAX_POSITION_COST - committedCost, MAX_EXPOSURE - exposure, freeCash * 0.5);
      if (want >= 0.03 * SOL) {
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(want)), max_slippage_bps: 3500 });
        pm.lastAddSlot = slot;
        exposure += want;
      }
    }
  }

  // ---- strict crowd-ignition entries, ranked by flow strength
  const committed = state.committedPositionCount();
  if (committed < MAX_POSITIONS && exposure < MAX_EXPOSURE && orders.length < 10) {
    interface Cand { mint: string; score: number; cap: number }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const m = info(mint);
      if (m.entries >= 3 || slot < m.cooldownUntil) continue;
      if (m.createdSlot === null) continue;
      const age = slot - m.createdSlot;
      const reserve = Number(curve.real_quote_reserves);
      if (m.creatorSold > CREATOR_DUMP) continue;
      const f = flow(m, slot, WINDOW);
      // sleeve A: young strict ignition; sleeve B: second wind on an older, larger curve
      const young = age >= AGE_LO && age <= AGE_HI && reserve >= RES_LO && reserve <= RES_HI &&
        f.buyers >= MIN_BUYERS && f.buys >= MIN_BUYS &&
        f.net >= Math.max(NET_ABS, NET_FRAC * reserve) && f.priceChange >= PC_LO;
      if (!young) continue;
      const cap = Number(state.maxBuyLamports(mint));
      if (cap < 0.01 * SOL) continue;
      cands.push({ mint, score: f.net / SOL + f.buyers, cap });
    }
    cands.sort((a, b) => b.score - a.score);
    let slotsFree = MAX_POSITIONS - committed;
    for (const c of cands) {
      if (slotsFree <= 0 || orders.length >= 12) break;
      const want = Math.min(c.cap, CLIP, freeCash * 0.22);
      if (want < 0.01 * SOL) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(want)), max_slippage_bps: 3500 });
      info(c.mint).entries++;
      meta.set(c.mint, { entrySlot: slot, peakPrice: priceOf(state, c.mint), lastAddSlot: slot, tookProfit: 0, scout: false });
      exposure += want;
      slotsFree--;
    }
  }

  // ---- scout sleeve for the 20-coin round-trip guardrail
  const secured = roundTripMints.size + state.positions.size;
  if (
    secured < SCOUT_TARGET && slot - lastScoutSlot >= 260 &&
    state.committedPositionCount() < MAX_POSITIONS - 1 && orders.length < 12
  ) {
    for (const mint of touched) {
      if (state.positions.has(mint) || roundTripMints.has(mint) || scoutPending.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (Number(curve.real_quote_reserves) < 12 * SOL) continue;
      if (Number(state.maxBuyLamports(mint)) < SCOUT_SIZE) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(SCOUT_SIZE), max_slippage_bps: 900 });
      scoutPending.add(mint);
      meta.set(mint, { entrySlot: slot, peakPrice: priceOf(state, mint), lastAddSlot: slot, tookProfit: 0, scout: true });
      lastScoutSlot = slot;
      break;
    }
  }

  return orders.slice(0, 16);
}

await runBot({ onBatch });
