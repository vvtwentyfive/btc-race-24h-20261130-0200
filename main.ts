// CBBTC 24h race bot: breakout entries filtered by trend and volatility, trailing-stop exits.
// Speaks agent-fun/bars-replay/v1 via vendor/makefun-bars.ts: hello once, then one batch per
// minute bar; every reply carries the orders decided on that bar, filled at the next bar open.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST_SPAN = 12;
const SLOW_SPAN = 48;
const BREAKOUT_BARS = 30;
const MOM_BARS = 20;
const VOL_BARS = 30;
const MIN_MOM_BPS = 35;
const MAX_VOL_BPS = 180;
const MIN_VOL_BPS = 4;
const TRAIL_BPS = 55;
const HARD_STOP_BPS = 90;
const TAKE_PROFIT_BPS = 220;
const MAX_HOLD_BARS = 240;
const COOLDOWN_BARS = 20;
const SIZE_NUM = 70n;
const SIZE_DEN = 100n;
const MAX_IMPACT_BPS = 20n;
const MAX_SLIPPAGE_BPS = 80;
const BREAKER_DD_BPS = 1200n;
const FALLBACK_SEQ = 1150;

interface Book {
  closes: number[];
  highs: number[];
  lows: number[];
  fast: number | null;
  slow: number | null;
  fastWarm: number[];
  slowWarm: number[];
  peak: number;
  entrySeq: number;
  lastExitSeq: number;
  traded: boolean;
}

const book: Book = {
  closes: [],
  highs: [],
  lows: [],
  fast: null,
  slow: null,
  fastWarm: [],
  slowWarm: [],
  peak: 0,
  entrySeq: -1,
  lastExitSeq: -1000000,
  traded: false,
};

let peakEquity: bigint | null = null;
let breakerTripped = false;

function stepEma(warm: number[], value: number | null, span: number, close: number): number | null {
  if (value !== null) return value + (2 / (span + 1)) * (close - value);
  warm.push(close);
  if (warm.length === span) {
    let sum = 0;
    for (const x of warm) sum += x;
    return sum / span;
  }
  return null;
}

function meanAbsDevBps(values: number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  const mean = sum / values.length;
  if (mean === 0) return 0;
  let dev = 0;
  for (const v of values) {
    const d = v - mean;
    dev += d < 0 ? -d : d;
  }
  return (dev / values.length / mean) * 10000;
}

// Decide whether an open position should be closed on this bar. The rules are
// checked in priority order by the caller only for reporting; any one firing
// means exit: hard stop, take-profit, trailing stop once in profit, time stop,
// or a trend break while underwater.
function shouldExitPosition(gainBps: number, fromPeakBps: number, trendDown: boolean, heldBars: number): boolean {
  return (
    gainBps <= -HARD_STOP_BPS ||
    gainBps >= TAKE_PROFIT_BPS ||
    (gainBps > 10 && fromPeakBps >= TRAIL_BPS) ||
    heldBars >= MAX_HOLD_BARS ||
    (trendDown && gainBps < 0)
  );
}

await runBars({
  onBatch(state: BarsState, batch): OrderInput[] {
    // Fold this batch's bar for our symbol into the indicator history.
    let fresh = false;
    let closeNow = 0;
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      fresh = true;
      const barClose = Number(bar.c);
      const barHigh = Number(bar.h);
      const barLow = Number(bar.l);
      closeNow = barClose;
      book.closes.push(barClose);
      book.highs.push(barHigh);
      book.lows.push(barLow);
      if (book.closes.length > 400) {
        book.closes.shift();
        book.highs.shift();
        book.lows.shift();
      }
      book.fast = stepEma(book.fastWarm, book.fast, FAST_SPAN, barClose);
      book.slow = stepEma(book.slowWarm, book.slow, SLOW_SPAN, barClose);
      if (barClose > book.peak) book.peak = barClose;
    }
    if (batch.fills.length > 0) {
      for (const f of batch.fills) if (f.status === 'filled') book.traded = true;
    }
    // Equity circuit breaker: stop opening new risk after a deep drawdown.
    if (peakEquity === null || state.equity > peakEquity) peakEquity = state.equity;
    if (peakEquity !== null && peakEquity > 0n) {
      const dd = ((peakEquity - state.equity) * 10000n) / peakEquity;
      if (dd >= BREAKER_DD_BPS) breakerTripped = true;
    }
    if (state.warmingUp || !fresh) return [];
    // Guard against a malformed bar (missing, zero, or non-finite close): skip
    // trading this batch rather than acting on a bogus price. Valid bars always
    // carry a positive finite close, so this never fires on well-formed data.
    if (!Number.isFinite(closeNow) || closeNow <= 0) return [];
    const held = state.positions.get(SYMBOL);

    // --- exits first: trailing stop, hard stop, take-profit, time stop, trend break ---
    if (held !== undefined) {
      const value = state.value(SYMBOL, held.qty);
      const cost = held.cost;
      const gainBps = cost > 0n ? Number(((value - cost) * 10000n) / cost) : 0;
      const fromPeakBps = book.peak > 0 ? ((book.peak - closeNow) / book.peak) * 10000 : 0;
      const trendDown = book.fast !== null && book.slow !== null && book.fast < book.slow;
      const heldBars = book.entrySeq >= 0 ? batch.seq - book.entrySeq : 0;
      const exit = shouldExitPosition(gainBps, fromPeakBps, trendDown, heldBars);
      if (exit) {
        book.lastExitSeq = batch.seq;
        book.entrySeq = -1;
        book.peak = closeNow;
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // --- entries: breakout + trend + momentum + volatility band, paced by a cooldown ---
    if (breakerTripped) return [];
    if (batch.seq - book.lastExitSeq < COOLDOWN_BARS) return [];
    if (book.fast === null || book.slow === null) return [];
    if (book.closes.length < BREAKOUT_BARS + 1) return [];
    const n = book.closes.length;
    const prevHighs = book.highs.slice(n - 1 - BREAKOUT_BARS, n - 1);
    let priorHigh = 0;
    for (const h of prevHighs) if (h > priorHigh) priorHigh = h;
    const momBase = book.closes[n - 1 - MOM_BARS];
    const momBps = momBase !== undefined && momBase > 0 ? ((closeNow - momBase) / momBase) * 10000 : 0;
    const volWindow = book.closes.slice(n - VOL_BARS);
    const volBps = meanAbsDevBps(volWindow);
    const trendUp = book.fast > book.slow;
    const breakout = closeNow > priorHigh && priorHigh > 0;
    const fallback = !book.traded && batch.seq >= FALLBACK_SEQ && momBps > 10 && trendUp;
    if (!fallback && !(breakout && trendUp && momBps >= MIN_MOM_BPS && volBps >= MIN_VOL_BPS && volBps <= MAX_VOL_BPS)) return [];

    let notional = (state.equity * SIZE_NUM) / SIZE_DEN;
    if (notional > state.cash) notional = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    if (notional < minNotional) return [];
    // Shrink while the modelled impact is too large; skip if it stays large at min size.
    let guard = 0;
    while (guard < 6) {
      const impact = state.impactBps(SYMBOL, notional);
      if (impact === null || impact <= MAX_IMPACT_BPS) break;
      notional = notional / 2n;
      if (notional < minNotional) return [];
      guard++;
    }
    book.entrySeq = batch.seq;
    book.peak = closeNow;
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  },
});
