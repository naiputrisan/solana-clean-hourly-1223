// Clean Hourly Solana paper bot: slow trend-timed exposure over the hourly
// Solana universe, long-only, paper money only.
//
// Idea, in one paragraph: buy-and-hold is the bar to beat, and over a 72-hour
// forward window the biggest lever is not which of seven highly correlated
// assets to hold but how much of the book is invested at all. So the bot
// starts half invested (equal weight, no history yet), then every six hours
// sets total exposure from a slow trend gauge on an equal-weight index of
// the universe: EMA(4h) versus EMA(72h). A confirmed uptrend takes exposure
// to 100%; a downtrend cuts it toward a 25% floor; and if the index sits
// more than 3% below its running peak a drawdown brake scales exposure to
// 30% of whatever the trend gauge said. Inside the invested sleeve, weights
// come from a soft (softmax) tilt against the last two hours' return --
// mild short-horizon reversal -- capped at the 25% per-symbol limit. A 5%
// of-equity no-trade band keeps turnover (and the 15 bps round-trip cost)
// down; the band narrows late in the run if too few trades have printed, so
// the eight-trade guardrail is met even in a quiet window.
//
// Everything is deterministic: no clock, no randomness, no network. Orders
// decided on a bar fill at the next bar's open, per the bars-replay model.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// --- strategy constants (tuned on the kit's dev window; see README) ---
const INITIAL_EXPOSURE = 0.5; // equal-weight sleeve before any trend exists
const FIRST_REBALANCE_BAR = 4; // first trend decision, in live bars
const REBALANCE_EVERY = 6; // hours between exposure decisions
const EMA_FAST = 4;
const EMA_SLOW = 72;
const EXPOSURE_FLOOR = 0.25; // never fully out on trend alone
const TREND_CENTER = 0.4; // exposure curve: clip(CENTER + GAIN * trend)
const TREND_GAIN = 200;
const BRAKE_DRAWDOWN = 0.03; // index this far under its peak trips the brake
const BRAKE_MULTIPLIER = 0.3;
const REVERSAL_LOOKBACK = 2; // hours of return the sleeve tilts against
const SOFTMAX_TEMP = 0.08; // tilt strength; larger = closer to equal weight
const NO_TRADE_BAND = 0.05; // fraction of equity; smaller moves are skipped
const LATE_BAND = 0.005; // narrowed band once the trade count needs help
const LATE_BAR = 48;
const MIN_ORDERS_WANTED = 12; // comfortably over the 8-trade guardrail
const MAX_SLIPPAGE_BPS = 10_000; // next-open gaps are market, not a reason to skip

const closes = new Map<string, number[]>();
const firstClose = new Map<string, number>();
let emaFast = 0;
let emaSlow = 0;
let indexPeak = 0;
let barsSeen = 0;
let ordersPlaced = 0;
let currentBatchSymbols = new Set<string>();

function recordBars(state: BarsState): number {
  // Fold this batch's closes in and return the equal-weight index level
  // (each symbol normalised by its first close), or 0 before any bar.
  for (const bar of state.latest.values()) {
    const history = closes.get(bar.symbol) ?? [];
    // state.latest holds each symbol's newest bar; only append when this
    // batch actually carried a fresh bar for the symbol.
    const fresh = currentBatchSymbols.has(bar.symbol);
    if (!fresh) continue;
    const close = Number(BigInt(bar.c));
    if (!firstClose.has(bar.symbol)) firstClose.set(bar.symbol, close);
    history.push(close);
    closes.set(bar.symbol, history);
  }
  let sum = 0;
  let count = 0;
  for (const [symbol, history] of closes) {
    if (history.length === 0) continue;
    sum += history[history.length - 1] / (firstClose.get(symbol) ?? history[0]);
    count += 1;
  }
  return count === 0 ? 0 : sum / count;
}

function updateTrend(index: number): void {
  if (index <= 0) return;
  if (barsSeen === 0) {
    emaFast = index;
    emaSlow = index;
    indexPeak = index;
  } else {
    emaFast += (2 / (EMA_FAST + 1)) * (index - emaFast);
    emaSlow += (2 / (EMA_SLOW + 1)) * (index - emaSlow);
    if (index > indexPeak) indexPeak = index;
  }
  barsSeen += 1;
}

function targetExposure(index: number): number {
  const trend = emaSlow > 0 ? emaFast / emaSlow - 1 : 0;
  const gauge = Math.max(0, Math.min(1, TREND_CENTER + TREND_GAIN * trend));
  let exposure = EXPOSURE_FLOOR + (1 - EXPOSURE_FLOOR) * gauge;
  if (indexPeak > 0 && index < indexPeak * (1 - BRAKE_DRAWDOWN)) {
    exposure *= BRAKE_MULTIPLIER;
  }
  return exposure;
}

function sleeveWeights(symbols: string[], exposure: number): Map<string, number> {
  // Softmax over negative recent return (reversal tilt), then cap each
  // weight at 25% and hand the overflow to the symbols still under the cap.
  const scores = new Map<string, number>();
  for (const symbol of symbols) {
    const history = closes.get(symbol) ?? [];
    const look = Math.min(REVERSAL_LOOKBACK, history.length - 1);
    const recent = look > 0 ? history[history.length - 1] / history[history.length - 1 - look] - 1 : 0;
    scores.set(symbol, -recent);
  }
  const best = Math.max(...scores.values());
  const raw = new Map<string, number>();
  let total = 0;
  for (const symbol of symbols) {
    const value = Math.exp(((scores.get(symbol) ?? 0) - best) / SOFTMAX_TEMP);
    raw.set(symbol, value);
    total += value;
  }
  const weights = new Map<string, number>();
  for (const symbol of symbols) weights.set(symbol, (exposure * (raw.get(symbol) ?? 0)) / total);
  for (let pass = 0; pass < 4; pass += 1) {
    let overflow = 0;
    let room = 0;
    for (const symbol of symbols) {
      const weight = weights.get(symbol) ?? 0;
      if (weight > 0.25) overflow += weight - 0.25;
      else room += 0.25 - weight;
    }
    if (overflow <= 0 || room <= 0) break;
    for (const symbol of symbols) {
      const weight = weights.get(symbol) ?? 0;
      weights.set(symbol, weight > 0.25 ? 0.25 : weight + (overflow * (0.25 - weight)) / room);
    }
  }
  return weights;
}

function ordersToward(state: BarsState, targets: Map<string, number>, liveBar: number): OrderInput[] {
  const equity = Number(state.equity);
  if (equity <= 0) return [];
  const band = (ordersPlaced < MIN_ORDERS_WANTED && liveBar >= LATE_BAR ? LATE_BAND : NO_TRADE_BAND) * equity;
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
  const sells: OrderInput[] = [];
  const buys: OrderInput[] = [];
  let cashLeft = Number(state.cash);

  for (const symbol of state.symbols.keys()) {
    const held = state.positions.get(symbol);
    const heldQty = held?.qty ?? 0n;
    const currentValue = Number(state.value(symbol, heldQty));
    const targetValue = (targets.get(symbol) ?? 0) * equity;
    const diff = targetValue - currentValue;
    if (diff < 0 && heldQty > 0n && (targetValue <= 0 || -diff > band)) {
      // Sell the whole position on a zero target; otherwise the fraction
      // of it that covers the excess value at the latest close.
      const qty = targetValue <= 0 || currentValue <= 0
        ? heldQty
        : (heldQty * BigInt(Math.floor(-diff))) / BigInt(Math.max(1, Math.floor(currentValue)));
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (diff > band && cashLeft > 0) {
      // A sell's proceeds never fund a buy in the same reply, so buys are
      // sized against cash on hand only, and inside the weight cap.
      const room = Number(state.weightRoom(symbol));
      const spend = Math.floor(Math.min(diff, cashLeft, room));
      if (spend >= Math.max(1, minNotional)) {
        buys.push({ side: 'buy', symbol, notional_quote_units: BigInt(spend), max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= spend;
      }
    }
  }
  const orders = [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  ordersPlaced += orders.length;
  return orders;
}

await runBars({
  onBatch(state, batch) {
    currentBatchSymbols = new Set(batch.bars.map((bar) => bar.symbol));
    const index = recordBars(state);
    updateTrend(index);
    if (state.warmingUp) return []; // history only; orders would be rejected

    const liveBar = state.seq - state.warmupBars;
    const symbols = [...state.symbols.keys()].filter((symbol) => state.close(symbol) !== null);
    if (symbols.length === 0) return [];

    if (liveBar === 0 && barsSeen < 12) {
      // No usable history yet: half invested, equal weight, and let the
      // trend gauge take over from the first rebalance bar.
      const each = INITIAL_EXPOSURE / symbols.length;
      return ordersToward(state, new Map(symbols.map((symbol) => [symbol, each])), liveBar);
    }
    const due = liveBar === 0 || (liveBar >= FIRST_REBALANCE_BAR && (liveBar - FIRST_REBALANCE_BAR) % REBALANCE_EVERY === 0);
    if (!due) return [];
    return ordersToward(state, sleeveWeights(symbols, targetExposure(index)), liveBar);
  },
});
