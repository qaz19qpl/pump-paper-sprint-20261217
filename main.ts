// Pump.fun 6H paper-trading bot, v2: follow large buys and early traction on
// bonding curves, size small against real reserves, and exit on the
// *realizable* sell value of the position (curve math), not the virtual
// spot price, which stays high even after the real SOL has been drained.
// Deterministic: decisions use only hello/batch data (slot, reserves, fills).
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables -------------------------------------------------------------
const WHALE_SOL = 2.0;           // a single buy at least this big is a signal
const MIN_REAL_SOL = 4;          // curve must already hold this much real SOL
const MAX_REAL_SOL = 60;         // past this the move is mostly done
const EARLY_AGE_SLOTS = 400;     // "early traction" age limit from creation
const EARLY_REAL_SOL = 6;        // early coin reaching this reserve is a signal
const MAX_PRICE_MULT = 3.5;        // skip coins already up >9x from launch price
const TARGET_FRAC = 0.004;        // position target as a share of real reserves
const TARGET_MIN = 0.08;         // SOL
const TARGET_MAX = 0.12;          // SOL
const ADD_WINDOW_SLOTS = 0;    // only add clips shortly after entry
const STOP_RATIO = 0.9;          // hard stop on realizable value vs cost
const TRAIL_ARM = 1.1;          // trailing stop arms above +18% realizable
const TRAIL_GIVEBACK = 0.95;      // exit at 90% of peak realizable ratio
const TAKE_PROFIT = 1.4;         // bank a 2x realizable move outright
const MAX_HOLD_SLOTS = 1000;     // absolute time stop
const STALE_SLOTS = 700;        // no trades on the curve for this long: exit
const COOLDOWN_SLOTS = 100000;   // effectively one entry per mint
const BUY_SLIPPAGE_BPS = 150;
const SELL_SLIPPAGE_BPS = 1500;
const MAX_ENTRIES = 34;          // cap total entries: limit fee drag
const STOP_AFTER_COMPLETED = 23; // guardrail is 20 round trips; stop soon after
const LAUNCH_PRICE = 30_000_000_000 / 1_073_000_000_000_000; // lamports/token

interface MintTrack {
  lastTradeSlot: number;
  lastWhaleSlot: number;
  lastWhaleSol: number;
  lastRealSol: number;
  entered: boolean;
  cooldownUntil: number;
  targetLamports: bigint;
  peakRatio: number;
  openSlot: number;
}

const tracks = new Map<string, MintTrack>();
const completedMints = new Set<string>();
let peakEquity = 0;
let entriesMade = 0;

function track(mint: string): MintTrack {
  let t = tracks.get(mint);
  if (!t) {
    t = {
      lastTradeSlot: -1,
      lastWhaleSlot: -1,
      lastWhaleSol: 0,
      lastRealSol: 0,
      entered: false,
      cooldownUntil: 0,
      targetLamports: 0n,
      peakRatio: 0,
      openSlot: -1,
    };
    tracks.set(mint, t);
  }
  return t;
}

function realSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / 1e9 : 0;
}

function spotPrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/**
 * What selling the whole position right now would gross on the curve
 * (constant-product against virtual reserves, capped by real reserves),
 * before curve/tx fees. This is the number that matters on exit.
 */
function realizableLamports(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves);
  const t = Number(tokens);
  if (vt <= 0 || t <= 0) return 0;
  const gross = (vq * t) / (vt + t);
  return Math.min(gross, Number(c.real_quote_reserves));
}

function pendingSides(state: BotState): Map<string, Set<string>> {
  const m = new Map<string, Set<string>>();
  for (const p of state.pending.values()) {
    let s = m.get(p.order.mint);
    if (!s) { s = new Set(); m.set(p.order.mint, s); }
    s.add(p.order.side);
  }
  return m;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const pending = pendingSides(state);
  const maxOrders = state.hello.caps.max_orders_per_batch;

  // ---- ingest this batch's trades --------------------------------------
  const signalNow = new Set<string>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const t = track(e.mint);
    t.lastTradeSlot = e.slot;
    const amtSol = Number(e.quote_amount) / 1e9;
    if (e.is_buy && amtSol >= WHALE_SOL) {
      t.lastWhaleSlot = e.slot;
      t.lastWhaleSol = amtSol;
      signalNow.add(e.mint);
    }
    const newReal = Number(e.real_quote_reserves) / 1e9;
    if (e.is_buy && t.lastRealSol < EARLY_REAL_SOL && newReal >= EARLY_REAL_SOL) {
      signalNow.add(e.mint);
    }
    t.lastRealSol = newReal;
  }

  // ---- bookkeeping from fills -------------------------------------------
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const t = track(f.mint);
    if (f.side === 'sell') {
      completedMints.add(f.mint);
      t.cooldownUntil = slot + COOLDOWN_SLOTS;
      t.targetLamports = 0n;
      t.peakRatio = 0;
      t.openSlot = -1;
    }
  }

  // ---- equity / drawdown guard -------------------------------------------
  let equity = Number(state.cash);
  for (const [mint, holding] of state.positions) {
    equity += realizableLamports(state, mint, holding.token_amount) * 0.985;
  }
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const riskScale = drawdown > 0.35 ? 0.25 : drawdown > 0.2 ? 0.5 : 1;

  // ---- exits -------------------------------------------------------------
  for (const [mint, holding] of state.positions) {
    const t = track(mint);
    if (t.openSlot < 0) t.openSlot = slot;
    const value = realizableLamports(state, mint, holding.token_amount) * 0.985;
    const ratio = Number(holding.cost_lamports) > 0 ? value / Number(holding.cost_lamports) : 1;
    if (ratio > t.peakRatio) t.peakRatio = ratio;
    if (pending.get(mint)?.has('sell')) continue;
    const curve = state.curves.get(mint);
    const heldSlots = slot - t.openSlot;
    const stale = t.lastTradeSlot > 0 && slot - t.lastTradeSlot > STALE_SLOTS;
    const shouldExit =
      (curve !== undefined && curve.complete) ||
      ratio <= STOP_RATIO ||
      ratio >= TAKE_PROFIT ||
      (t.peakRatio >= TRAIL_ARM && ratio <= t.peakRatio * TRAIL_GIVEBACK) ||
      heldSlots >= MAX_HOLD_SLOTS ||
      (stale && heldSlots > 300);
    if (shouldExit && orders.length < maxOrders) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      t.targetLamports = 0n;
    }
  }

  // ---- add clips while building toward target ------------------------------
  let committed = state.committedPositionCount();
  const maxPositions = state.hello.caps.max_open_positions;
  for (const [mint, holding] of state.positions) {
    if (orders.length >= maxOrders) break;
    const t = track(mint);
    if (t.targetLamports <= 0n) continue;
    if (holding.cost_lamports >= t.targetLamports) continue;
    if (slot - t.openSlot > ADD_WINDOW_SLOTS) continue;
    if (pending.get(mint)?.has('sell')) continue;
    const value = realizableLamports(state, mint, holding.token_amount) * 0.985;
    if (value / Number(holding.cost_lamports) < 0.95) continue;
    const cap = state.maxBuyLamports(mint);
    if (cap < 10_000_000n) continue;
    let amount = t.targetLamports - holding.cost_lamports;
    const capClip = (cap * 98n) / 100n;
    if (amount > capClip) amount = capClip;
    const cashClip = state.freeCashLamports() / 4n;
    if (amount > cashClip) amount = cashClip;
    if (amount < 10_000_000n) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
  }

  // ---- new entries ---------------------------------------------------------
  if (committed < maxPositions && orders.length < maxOrders && entriesMade < MAX_ENTRIES && completedMints.size < STOP_AFTER_COMPLETED && drawdown < 0.05) {
    // candidates: whale buys in this batch, plus early coins whose reserve
    // just crossed the traction floor (checked on their latest trade)
    const candMints = new Set<string>(signalNow);
    interface Cand { mint: string; score: number; real: number }
    const cands: Cand[] = [];
    for (const mint of candMints) {
      if (state.positions.has(mint) || pending.has(mint)) continue;
      const t = track(mint);
      if (t.entered || slot < t.cooldownUntil) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const real = realSol(state, mint);
      if (real < MIN_REAL_SOL || real > MAX_REAL_SOL) continue;
      const price = spotPrice(state, mint);
      if (price <= 0 || price / LAUNCH_PRICE > MAX_PRICE_MULT) continue;
      const whale = t.lastWhaleSlot >= slot - 2 ? t.lastWhaleSol : 0;
      const early = curve.created_slot !== null && slot - curve.created_slot <= EARLY_AGE_SLOTS;
      if (whale <= 0 && !early) continue;
      const score = whale * 2 + (early ? real / 4 : 0) + Math.min(real, 40) / 20;
      cands.push({ mint, score, real });
    }
    cands.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : 1));
    for (const cand of cands) {
      if (committed >= maxPositions || orders.length >= maxOrders) break;
      const cap = state.maxBuyLamports(cand.mint);
      if (cap < 10_000_000n) continue;
      const targetSol = Math.min(TARGET_MAX, Math.max(TARGET_MIN, cand.real * TARGET_FRAC)) * riskScale;
      const target = BigInt(Math.round(targetSol * 1e9));
      let amount = target;
      const capClip = (cap * 98n) / 100n;
      if (amount > capClip) amount = capClip;
      const cashClip = state.freeCashLamports() / 4n;
      if (amount > cashClip) amount = cashClip;
      if (amount < 10_000_000n) continue;
      const t = track(cand.mint);
      t.targetLamports = target;
      t.entered = true;
      entriesMade++;
      t.peakRatio = 0;
      t.openSlot = slot;
      committed++;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    }
  }

  return orders;
}

await runBot({
  onHello(state) {
    console.error(`hello capital=${state.hello.capital.lamports} caps=${JSON.stringify(state.hello.caps)}`);
  },
  onBatch,
});
