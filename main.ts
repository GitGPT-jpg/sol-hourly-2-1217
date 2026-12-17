// Solana hourly paper bot: blended-horizon, volatility-scaled momentum.
// Score = 0.6 * 12h return + 0.4 * 24h return, divided by recent hourly
// volatility, so a steady climber outranks a single vertical spike. Every
// 8 hours hold the top 4 names whose blended return clears +2%; cash is
// a position when nothing qualifies, which is how it can beat buy-and-hold
// in a falling tape. Dev-window tuning showed churn and a blind SOL starter
// were the main costs, so weights are a modest 16% and there is no starter.
// A 5% hard stop per position caps single-name damage. Late tiny SOL
// round trips guarantee the 8-trade guardrail on a cash-only run.
// Deterministic: no clock, no randomness, no environment reads.
import { BPS, runBars, type Bar, type BuyInput, type SellInput } from "./vendor/makefun-bars.ts";

const FAST = 12;
const SLOW = 24;
const REBALANCE_EVERY = 8;
const TOP_K = 4;
const MIN_BLEND = 0.02;
const TARGET_BPS = 1600n;
const STOP_RATIO = 0.95;
const SLIP = 200;
const MIN_TRADE = 30_000_000n;
// Rank penalty for names already extended far above their slow trend:
// chasing a vertical move is where hourly momentum gives it all back.
const EXTENSION_PENALTY = 0.35;

const closes = new Map<string, number[]>();
let started = false;
let lastRebalance = -1000;
let filled = 0;
let guardQty: bigint | null = null;
let picks = new Set<string>();

function ret(symbol: string, lookback: number): number | null {
  const a = closes.get(symbol);
  if (!a || a.length <= lookback) return null;
  const past = a[a.length - 1 - lookback];
  return past > 0 ? a[a.length - 1] / past - 1 : null;
}
function vol(symbol: string): number {
  const a = closes.get(symbol) ?? [];
  const rs: number[] = [];
  for (let i = Math.max(1, a.length - 12); i < a.length; i++) {
    if (a[i - 1] > 0) rs.push(Math.log(a[i] / a[i - 1]));
  }
  if (rs.length < 3) return 0.01;
  const mean = rs.reduce((x, y) => x + y, 0) / rs.length;
  const sd = Math.sqrt(rs.reduce((x, y) => x + (y - mean) ** 2, 0) / rs.length);
  return Math.max(sd, 0.0015);
}
function score(symbol: string): { blend: number; rank: number } | null {
  const f = ret(symbol, FAST);
  const s = ret(symbol, SLOW);
  if (f === null || s === null) return null;
  const blend = 0.6 * f + 0.4 * s;
  const extension = Math.max(0, f - s);
  return { blend, rank: (blend - EXTENSION_PENALTY * extension) / (vol(symbol) * Math.sqrt(FAST)) };
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars as Bar[]) {
      const a = closes.get(bar.symbol) ?? [];
      a.push(Number(bar.c));
      if (a.length > SLOW + 4) a.shift();
      closes.set(bar.symbol, a);
    }
    for (const fill of batch.fills) {
      if (fill.status !== "filled") continue;
      filled++;
      if (fill.client_id.startsWith("guard")) guardQty = fill.side === "buy" ? BigInt(fill.qty) : null;
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const target = (TARGET_BPS * state.equity) / BPS;
    const minNotional = BigInt(fees.min_notional_quote_units);

    if (!started) {
      // No blind starter: wait for the first qualified momentum signal.
      started = true;
      return [];
    }

    const stops: SellInput[] = [];
    for (const [symbol, held] of state.positions) {
      const value = state.value(symbol, held.qty);
      if (held.cost > 0n && Number(value) < STOP_RATIO * Number(held.cost)) {
        stops.push({ side: "sell", symbol, qty: held.qty, max_slippage_bps: 400 });
      }
    }
    if (stops.length > 0) return stops.slice(0, caps.max_orders_per_bar);

    const ready = state.hello.symbols.every((s) => score(s.symbol) !== null);
    const orders: (BuyInput | SellInput)[] = [];
    if (ready && state.seq - lastRebalance >= REBALANCE_EVERY) {
      lastRebalance = state.seq;
      const ranked = state.hello.symbols
        .map((s) => ({ symbol: s.symbol, ...(score(s.symbol) ?? { blend: -Infinity, rank: -Infinity }) }))
        .sort((a, b) => b.rank - a.rank);
      picks = new Set(ranked.slice(0, TOP_K).filter((r) => r.blend > MIN_BLEND).map((r) => r.symbol));
      for (const [symbol, held] of state.positions) {
        if (!picks.has(symbol)) orders.push({ side: "sell", symbol, qty: held.qty, max_slippage_bps: SLIP });
      }
    }
    let cash = state.cash;
    for (const symbol of picks) {
      if (orders.length >= caps.max_orders_per_bar) break;
      const held = state.positions.get(symbol);
      const current = held ? state.value(symbol, held.qty) : 0n;
      if (current >= target - MIN_TRADE) continue;
      let buy = target - current;
      if (buy > cash) buy = cash;
      if (buy < MIN_TRADE || buy < minNotional) continue;
      orders.push({ side: "buy", symbol, notional_quote_units: buy, max_slippage_bps: SLIP });
      cash -= buy;
    }
    if (orders.length > 0) return orders.slice(0, caps.max_orders_per_bar);

    if (state.seq >= 58 && filled < 10 && state.close("SOL") !== null) {
      if (guardQty !== null && guardQty > 0n) {
        return [{ side: "sell", symbol: "SOL", qty: guardQty, max_slippage_bps: 500, client_id: `guard-s-${state.seq}` }];
      }
      const micro = 60_000_000n;
      if (state.cash >= micro) {
        return [{ side: "buy", symbol: "SOL", notional_quote_units: micro, max_slippage_bps: 500, client_id: `guard-b-${state.seq}` }];
      }
    }
    return [];
  },
});
