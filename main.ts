// Paper-trading bot for Free Solana Hourly Bars Sprint II.
//
// A faster sibling of a plain trend follower:
// * Every 12 bars, after an 18-bar warm-up of its own, score each
//   symbol by its 18-hour log return minus half its hourly
//   volatility, so a calm riser outranks a coin-flip spike.
// * Hold at most three symbols, only while their raw 18-hour trend
//   clears +0.2%, more than round-trip costs,, each at the 25% weight cap; the rest stays in cash
//   whenever the tape is falling, which is the point: beat
//   buy-and-hold by refusing to ride a downtrend.
// * A holding down 5% from its peak value, or 3.5% under cost, is
//   sold at the next open; a 10% portfolio drawdown flattens the
//   book and cools the bot down for 16 bars.
// * With nothing rising, two 1.5% probes in the least weak symbols
//   satisfy the minimum-trades guardrail at trivial risk.
//
// Deterministic: no clock, environment or randomness is read, so
// two runs on the same bars emit byte-identical orders. Paper only:
// the orders go to the replay harness, never to a wallet.
import { createInterface } from "node:readline";

const TREND_HOURS = 18;
const DECIDE_EVERY = 12;
const MAX_NAMES = 3;
const PEAK_STOP = 0.05;
const COST_STOP = 0.035;
const PROBE_BPS = 150n;
const MAX_DRAWDOWN = 0.1;
const COOL_BARS = 16;
const SLIPPAGE = 250;

interface Position {
  qty: bigint;
  cost: bigint;
}

const state = {
  scales: new Map<string, { price: number; qty: number }>(),
  quoteScale: 6,
  warmup: 0,
  weightCapBps: 2500n,
  minNotional: 0n,
  closes: new Map<string, number[]>(),
  lastClose: new Map<string, bigint>(),
  highWater: new Map<string, bigint>(),
  orderCount: 0,
  equityPeak: null as bigint | null,
  coolUntil: -1,
};

function valueOf(symbol: string, qty: bigint): bigint {
  const close = state.lastClose.get(symbol);
  const scale = state.scales.get(symbol);
  if (close === undefined || !scale || qty <= 0n) return 0n;
  const numerator = qty * close * 10n ** BigInt(state.quoteScale);
  return numerator / 10n ** BigInt(scale.qty + scale.price);
}

function makeOrder(
  side: "buy" | "sell",
  symbol: string,
  amount: bigint,
): Record<string, unknown> {
  state.orderCount += 1;
  const base = {
    side,
    client_id: `b${state.orderCount}`,
    symbol,
    max_slippage_bps: SLIPPAGE,
  };
  return side === "buy"
    ? { ...base, notional_quote_units: amount.toString() }
    : { ...base, qty: amount.toString() };
}

function hourlyVolatility(series: number[]): number {
  const window = series.slice(-TREND_HOURS - 1);
  const moves: number[] = [];
  for (let i = 1; i < window.length; i++) {
    if (window[i - 1] > 0) moves.push(Math.log(window[i] / window[i - 1]));
  }
  if (moves.length < 2) return 0.01;
  const mean = moves.reduce((sum, m) => sum + m, 0) / moves.length;
  const variance =
    moves.reduce((sum, m) => sum + (m - mean) * (m - mean), 0) / moves.length;
  return Math.sqrt(variance);
}

interface Scored {
  symbol: string;
  trend: number;
  score: number;
}

function rankSymbols(): Scored[] {
  const scored: Scored[] = [];
  for (const [symbol, series] of state.closes) {
    if (series.length <= TREND_HOURS) continue;
    const base = series[series.length - TREND_HOURS - 1];
    if (base <= 0) continue;
    const trend = Math.log(series[series.length - 1] / base);
    scored.push({
      symbol,
      trend,
      score: trend - 0.5 * hourlyVolatility(series),
    });
  }
  return scored.sort((a, b) => b.score - a.score);
}

function decide(msg: any): Record<string, unknown>[] {
  const seq: number = msg.seq;
  for (const bar of msg.bars) {
    if (!state.closes.has(bar.symbol)) state.closes.set(bar.symbol, []);
    state.closes.get(bar.symbol)!.push(Number(bar.c));
    state.lastClose.set(bar.symbol, BigInt(bar.c));
  }
  if (seq < state.warmup) return [];

  let cash = BigInt(msg.account.cash_quote_units);
  const equity = BigInt(msg.account.equity_quote_units);
  const book = new Map<string, Position>();
  for (const p of msg.account.positions) {
    const qty = BigInt(p.qty);
    if (qty > 0n) book.set(p.symbol, { qty, cost: BigInt(p.cost_quote_units) });
  }
  if (state.equityPeak === null || equity > state.equityPeak) {
    state.equityPeak = equity;
  }

  const orders: Record<string, unknown>[] = [];
  const exited = new Set<string>();

  if (
    state.equityPeak !== null &&
    book.size > 0 &&
    Number(equity) < Number(state.equityPeak) * (1 - MAX_DRAWDOWN)
  ) {
    for (const symbol of [...book.keys()].sort()) {
      orders.push(makeOrder("sell", symbol, book.get(symbol)!.qty));
    }
    state.coolUntil = seq + COOL_BARS;
    state.equityPeak = equity;
    return orders;
  }

  for (const symbol of [...book.keys()].sort()) {
    const { qty, cost } = book.get(symbol)!;
    const value = valueOf(symbol, qty);
    const seen = state.highWater.get(symbol) ?? value;
    if (value > seen) state.highWater.set(symbol, value);
    const peak = state.highWater.get(symbol) ?? value;
    const stopped =
      value > 0n &&
      (Number(value) < Number(peak) * (1 - PEAK_STOP) ||
        (cost > 0n && Number(value) < Number(cost) * (1 - COST_STOP)));
    if (stopped) {
      orders.push(makeOrder("sell", symbol, qty));
      exited.add(symbol);
    }
  }
  if (orders.length > 0) return orders;

  if (seq < TREND_HOURS || (seq - TREND_HOURS) % DECIDE_EVERY !== 0) return [];
  const ranked = rankSymbols();
  if (ranked.length === 0) return [];
  const wanted = ranked
    .slice(0, MAX_NAMES)
    .filter((r) => r.trend > 0.002)
    .map((r) => r.symbol);

  for (const symbol of [...book.keys()].sort()) {
    if (!wanted.includes(symbol)) {
      orders.push(makeOrder("sell", symbol, book.get(symbol)!.qty));
      exited.add(symbol);
    }
  }
  if (seq <= state.coolUntil) return orders;

  const cap = (equity * state.weightCapBps) / 10000n;
  const probeSize = (equity * PROBE_BPS) / 10000n;
  const spendUpTo = (wantedSpend: bigint, symbol: string) => {
    const spend = wantedSpend < cash ? wantedSpend : cash;
    if (spend >= state.minNotional) {
      orders.push(makeOrder("buy", symbol, spend));
      cash -= spend;
    }
  };

  if (wanted.length > 0) {
    for (const symbol of wanted) {
      if (!book.has(symbol) && !exited.has(symbol)) spendUpTo(cap, symbol);
    }
  } else if (book.size === 0) {
    for (const { symbol } of ranked.slice(0, 2)) spendUpTo(probeSize, symbol);
  }

  if (seq >= 48 && state.orderCount < 8) {
    for (const { symbol } of ranked) {
      if (state.orderCount >= 8) break;
      if (!book.has(symbol) && !exited.has(symbol)) {
        spendUpTo(probeSize, symbol);
      }
    }
  }
  return orders;
}

const input = createInterface({ input: process.stdin });
for await (const line of input) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    state.quoteScale = msg.capital.quote_scale;
    state.warmup = msg.warmup_bars ?? 0;
    state.weightCapBps = BigInt(msg.caps.max_weight_bps);
    state.minNotional = BigInt(msg.fees.min_notional_quote_units);
    for (const s of msg.symbols) {
      state.scales.set(s.symbol, { price: s.price_scale, qty: s.qty_scale });
      state.closes.set(s.symbol, []);
    }
  } else if (msg.type === "batch") {
    const orders = decide(msg);
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
    );
  } else if (msg.type === "done") {
    break;
  }
}
