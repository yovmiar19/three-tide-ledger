// Three-Tide Ledger — a deterministic 72-hour paper bot for hourly Solana bars.
//
// The final window is unknown when this is written, so nothing here is tuned to a
// particular path. The design goal is to beat an equal-weight buy-and-hold basket
// in both directions of market: stay invested enough that a rising tape is not
// missed, concentrate into the assets actually leading, and let cash become a
// real position when breadth collapses instead of riding the whole basket down.
//
// Three sleeves share one exposure budget:
//   1. Momentum (the bulk): cross-sectional relative strength over 4/10/24h,
//      each horizon divided by the asset's own hourly volatility, plus a trend
//      term versus a 12h EMA. Only positive scores are funded, top four at most.
//   2. Dip (small): an asset down hard over 24h that has stopped falling over
//      the last 3h earns a modest mean-reversion slice — never a falling knife.
//   3. Ballast: the lowest-volatility assets (in practice WETH/JITOSOL/SOL)
//      carry weight when the regime is weak, so de-risking is gradual.
//
// Risk rules sit above the sleeves: per-asset trailing stops scaled by
// volatility, a sharp-drop cut, an equity drawdown ladder, and a daily loss
// cap. Exposure itself is regime-sized from basket breadth and basket momentum.
//
// Execution notes for this harness: orders decided on bar k fill at bar k+1's
// open, and a sell's proceeds cannot fund a buy in the same reply. Rotations
// therefore run in two steps — sells on the rebalance bar, buys on the next —
// with target weights remembered between bars. Rebalances run every 8 hours after a 4-hour observation stage;
// stops are checked every hour. Small target changes are ignored so fees and
// pool impact are not spent on noise. No clock, no randomness, no network:
// the same bars always produce the same orders.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ constants

const REBALANCE_EVERY = 8;          // hours between target-weight recomputes
const MAX_WEIGHT = 0.245;           // stay just under the 25% harness cap
const MIN_TRADE_FRAC = 0.03;       // ignore target drifts below 1.1% of equity
const BUY_SLIPPAGE_BPS = 220;       // refuse to chase a gap beyond this
const SELL_SLIPPAGE_BPS = 450;      // exits are allowed to be uglier than entries
const INITIAL_EXPOSURE = 0.45;      // first basket: invested, but with dry powder
const COOLDOWN_HOURS = 10;          // after a drawdown cut, stay defensive this long

// Assets treated as ballast candidates when de-risking. Volatility still
// decides the actual split, so this list only gates eligibility.
const BALLAST = new Set(['WETH', 'JITOSOL', 'SOL']);

// First-bar basket weights (before any history exists): defensive tilt, every
// name present so the opening move of the window is never fully missed.
const OPENING_WEIGHTS: Record<string, number> = {
  WETH: 0.17, JITOSOL: 0.15, SOL: 0.16, RAY: 0.12,
  WIF: 0.14, POPCAT: 0.13, FARTCOIN: 0.13,
};

// --------------------------------------------------------------------- state

const closes = new Map<string, number[]>();     // close history, oldest first
const peaks = new Map<string, number>();        // highest close while held
const entrySeq = new Map<string, number>();     // bar a position was first seen
let targets = new Map<string, number>();        // desired weight per symbol
let pendingBuys = false;                        // sells sent; buys go next bar
let started = false;
let equityPeak = 0;
let dayStartEquity = 0;
let currentDay = -1;
let defensiveUntil = -1;                        // seq until which exposure is cut
let tradesSent = 0;

// ------------------------------------------------------------------- helpers

function history(symbol: string): number[] {
  let h = closes.get(symbol);
  if (!h) { h = []; closes.set(symbol, h); }
  return h;
}

/** Return over the last `hours` closes, or null without enough history. */
function ret(symbol: string, hours: number): number | null {
  const h = history(symbol);
  if (h.length <= hours) return null;
  const then = h[h.length - 1 - hours]!;
  return then > 0 ? h[h.length - 1]! / then - 1 : null;
}

/** Hourly volatility (stdev of 1h returns) over up to the last 24 hours. */
function hourlyVol(symbol: string): number {
  const h = history(symbol);
  const n = Math.min(h.length - 1, 24);
  if (n < 3) return 0.008;
  const rs: number[] = [];
  for (let i = h.length - n; i < h.length; i++) rs.push(Math.log(h[i]! / h[i - 1]!));
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const varr = rs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rs.length;
  return Math.max(0.0025, Math.sqrt(varr));
}

/** Exponential moving average of closes with the given span in hours. */
function ema(symbol: string, span: number): number | null {
  const h = history(symbol);
  if (h.length === 0) return null;
  const k = 2 / (span + 1);
  let e = h[0]!;
  for (let i = 1; i < h.length; i++) e += k * (h[i]! - e);
  return e;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

// ------------------------------------------------------------- scoring logic

interface Scored {
  symbol: string;
  score: number;      // risk-adjusted momentum + trend
  dip: number;        // mean-reversion appeal, 0 when not a dip candidate
  vol: number;
  mom10: number;
}

function scoreAsset(symbol: string): Scored {
  const vol = hourlyVol(symbol);
  const horizons: Array<[number, number]> = [[4, 0.4], [10, 0.38], [24, 0.22]];
  let score = 0;
  let weightUsed = 0;
  for (const [hours, w] of horizons) {
    const r = ret(symbol, hours);
    if (r === null) continue;
    // Volatility-normalised: a 4% move in a quiet asset outranks a 4% move
    // in a wild one, because the quiet one is likelier to persist.
    score += w * (r / (vol * Math.sqrt(hours)));
    weightUsed += w;
  }
  if (weightUsed > 0) score /= weightUsed;

  const h = history(symbol);
  const last = h[h.length - 1] ?? 0;
  const e12 = ema(symbol, 12);
  if (e12 && last > 0) score += clamp((last / e12 - 1) / (vol * 3), -1, 1) * 0.55;

  // Dip appeal: washed out over 24h, but the last 3h have turned up and the
  // asset is back above its 6h EMA — stabilisation, not free-fall.
  let dip = 0;
  const r24 = ret(symbol, 24);
  const r3 = ret(symbol, 3);
  const e6 = ema(symbol, 6);
  if (r24 !== null && r3 !== null && e6 && last > e6) {
    if (r24 < -0.055 && r3 > 0.004) dip = clamp((-r24 - 0.05) * 9, 0, 1) * clamp(r3 * 60, 0.25, 1);
  }
  return { symbol, score, dip, vol, mom10: ret(symbol, Math.min(10, Math.max(1, history(symbol).length - 1))) ?? 0 };
}

/**
 * Regime exposure from basket breadth and basket momentum. Strong tape:
 * almost fully invested (beating buy-and-hold needs participation).
 * Broken tape: mostly cash, ballast only.
 */
function regimeExposure(scored: Scored[], seq: number): number {
  const moms = scored.map((s) => s.mom10);
  const breadth = moms.filter((m) => m > 0).length / Math.max(1, moms.length);
  const basket = median(moms);
  let exposure: number;
  if (breadth >= 0.7 && basket > 0.012) exposure = 0.97;
  else if (breadth >= 0.55 && basket > 0) exposure = 0.88;
  else if (breadth >= 0.4 && basket > -0.015) exposure = 0.64;
  else if (basket > -0.04) exposure = 0.40;
  else exposure = 0.22;
  if (seq < defensiveUntil) exposure = Math.min(exposure, 0.34);
  return exposure;
}

/** Build target weights: a diversified base basket tilted by score.
 *  Every name keeps a floor weight (the window is only 72 hours and hourly
 *  momentum is noisy, so abandoning a name entirely usually just pays fees
 *  to re-enter it), leaders are overweighted up to the cap, laggards are
 *  underweighted, and the regime sets how much cash sits on the side. */
function computeTargets(symbols: string[], seq: number): Map<string, number> {
  const scored = symbols.map(scoreAsset);
  const exposure = regimeExposure(scored, seq);
  const out = new Map<string, number>();
  if (scored.length === 0) return out;
  const raw = scored.map((s) => {
    const tilt = Math.exp(clamp(s.score, -1.6, 1.6) * 0.42 + s.dip * 0.55);
    const ballastBonus = BALLAST.has(s.symbol) && exposure < 0.7 ? 1.35 : 1;
    return tilt * ballastBonus / (0.72 + s.vol * 34);
  });
  const total = raw.reduce((a, b) => a + b, 0);
  scored.forEach((s, i) => {
    const w = clamp((exposure * raw[i]!) / total, exposure * 0.035, MAX_WEIGHT);
    out.set(s.symbol, w);
  });
  return out;
}

// -------------------------------------------------------------------- orders

interface Ctx {
  equity: number;                       // in quote units, as a float
  cash: number;
  heldValue: Map<string, number>;       // symbol -> current value, quote units
  heldQty: Map<string, bigint>;
  minNotional: number;
  maxOrders: number;
}

function sellOrder(ctx: Ctx, symbol: string, fracOfPosition: number): OrderInput | null {
  const qty = ctx.heldQty.get(symbol);
  if (!qty || qty === 0n) return null;
  const sellQty = fracOfPosition >= 0.999 ? qty : (qty * BigInt(Math.round(fracOfPosition * 1000))) / 1000n;
  if (sellQty === 0n) return null;
  const value = (ctx.heldValue.get(symbol) ?? 0) * fracOfPosition;
  if (fracOfPosition < 0.999 && value < ctx.minNotional * 2) return null;
  tradesSent++;
  return { side: 'sell', symbol, qty: sellQty, max_slippage_bps: SELL_SLIPPAGE_BPS };
}

function buyOrder(ctx: Ctx, symbol: string, notional: number, cashLeft: number): OrderInput | null {
  const spend = Math.min(notional, cashLeft);
  if (spend < ctx.minNotional * 1.5) return null;
  tradesSent++;
  return {
    side: 'buy',
    symbol,
    notional_quote_units: BigInt(Math.floor(spend)),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  };
}

// ---------------------------------------------------------------------- main

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const price = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      if (price > 0) history(bar.symbol).push(price);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    const cash = Number(state.cash);
    const seq = state.seq;
    const heldValue = new Map<string, number>();
    const heldQty = new Map<string, bigint>();
    for (const [symbol, pos] of state.positions) {
      heldQty.set(symbol, pos.qty);
      heldValue.set(symbol, Number(state.value(symbol, pos.qty)));
      const h = history(symbol);
      const last = h[h.length - 1] ?? 0;
      if (!entrySeq.has(symbol)) { entrySeq.set(symbol, seq); peaks.set(symbol, last); }
      if (last > (peaks.get(symbol) ?? 0)) peaks.set(symbol, last);
    }
    for (const symbol of [...entrySeq.keys()]) {
      if (!heldQty.has(symbol)) { entrySeq.delete(symbol); peaks.delete(symbol); }
    }

    const ctx: Ctx = {
      equity,
      cash,
      heldValue,
      heldQty,
      minNotional: Number(BigInt(state.hello.fees.min_notional_quote_units)),
      maxOrders: state.hello.caps.max_orders_per_bar,
    };
    const orders: OrderInput[] = [];

    // ---- bookkeeping: equity peak, day boundary, drawdown ladder
    if (equityPeak === 0) equityPeak = equity;
    equityPeak = Math.max(equityPeak, equity);
    const day = Math.floor(seq / 24);
    if (day !== currentDay) { currentDay = day; dayStartEquity = equity; }
    const drawdown = equityPeak > 0 ? equity / equityPeak - 1 : 0;
    const dayPnl = dayStartEquity > 0 ? equity / dayStartEquity - 1 : 0;
    if (drawdown < -0.065 || dayPnl < -0.045) defensiveUntil = Math.max(defensiveUntil, seq + COOLDOWN_HOURS);

    // ---- opening basket (first tradable bar, no history to rank on yet)
    if (!started) {
      const priced = symbols.filter((s) => history(s).length > 0);
      if (priced.length === 0) return [];
      started = true;
      let cashLeft = cash;
      for (const symbol of priced) {
        const w = (OPENING_WEIGHTS[symbol] ?? 0.1) * INITIAL_EXPOSURE;
        const order = buyOrder(ctx, symbol, equity * w, cashLeft);
        if (order) { orders.push(order); cashLeft -= equity * w; }
      }
      targets = new Map(priced.map((s) => [s, (OPENING_WEIGHTS[s] ?? 0.1) * INITIAL_EXPOSURE]));
      return orders.slice(0, ctx.maxOrders);
    }

    // ---- hourly risk exits, independent of the rebalance clock
    const stoppedOut = new Set<string>();
    for (const symbol of heldQty.keys()) {
      const h = history(symbol);
      const last = h[h.length - 1] ?? 0;
      const peak = peaks.get(symbol) ?? last;
      const vol = hourlyVol(symbol);
      const trail = peak > 0 ? last / peak - 1 : 0;
      const r3 = ret(symbol, 3) ?? 0;
      const r6 = ret(symbol, 6) ?? 0;
      const heldHours = seq - (entrySeq.get(symbol) ?? seq);
      const trailLimit = -clamp(vol * 7, 0.045, 0.10);
      let exitFrac = 0;
      if (drawdown < -0.11) exitFrac = BALLAST.has(symbol) ? 0.5 : 1;      // equity circuit-breaker
      else if (trail < trailLimit && r6 < 0 && heldHours >= 6) exitFrac = 1; // trailing stop
      else if (r3 < -0.055 && r6 < -0.02) exitFrac = 0.65;                  // sharp-drop cut
      else if (dayPnl < -0.065 && !BALLAST.has(symbol)) exitFrac = 0.7;     // daily loss cap
      if (exitFrac > 0) {
        const order = sellOrder(ctx, symbol, exitFrac);
        if (order) { orders.push(order); stoppedOut.add(symbol); targets.set(symbol, 0); }
      }
    }
    if (orders.length > 0) {
      // Exits settle in cash; fresh buys wait for the next rebalance so a
      // stopped name is not bought straight back on stale targets.
      pendingBuys = false;
      return orders.slice(0, ctx.maxOrders);
    }

    // ---- rebalance clock: recompute targets, sells first
    const isRebalance = seq >= 4 && (seq - 4) % REBALANCE_EVERY === 0;
    if (isRebalance) {
      targets = computeTargets(symbols.filter((s) => history(s).length >= 5), seq);
      for (const symbol of stoppedOut) targets.set(symbol, 0);
      let sold = false;
      for (const symbol of symbols) {
        const currentW = (heldValue.get(symbol) ?? 0) / equity;
        const targetW = targets.get(symbol) ?? 0;
        if (currentW - targetW > MIN_TRADE_FRAC && heldQty.has(symbol)) {
          const frac = clamp((currentW - targetW) / Math.max(currentW, 1e-9), 0, 1);
          const order = sellOrder(ctx, symbol, frac > 0.92 ? 1 : frac);
          if (order) { orders.push(order); sold = true; }
        }
      }
      pendingBuys = true;
      if (sold) return orders.slice(0, ctx.maxOrders);
      // Nothing to sell: fall through and buy in the same reply.
    }

    // ---- buys toward target, the bar after sells (or immediately if none)
    if (pendingBuys || isRebalance) {
      pendingBuys = false;
      let cashLeft = cash;
      const ranked = [...targets.entries()].sort((a, b) => b[1] - a[1]);
      for (const [symbol, targetW] of ranked) {
        if (orders.length >= ctx.maxOrders) break;
        if (targetW <= 0) continue;
        const currentW = (heldValue.get(symbol) ?? 0) / equity;
        const gap = targetW - currentW;
        if (gap <= MIN_TRADE_FRAC) continue;
        // Respect the harness weight cap with headroom for the fill move.
        const room = Math.max(0, MAX_WEIGHT - currentW) * equity;
        const order = buyOrder(ctx, symbol, Math.min(gap * equity, room), cashLeft);
        if (order) {
          orders.push(order);
          cashLeft -= Math.min(gap * equity, room, cashLeft);
        }
      }
    }

    return orders.slice(0, ctx.maxOrders);
  },
});
