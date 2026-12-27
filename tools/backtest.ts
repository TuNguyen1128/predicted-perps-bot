// Replays the live decision function over recent hourly BTC candles, in back-to-back seven-day races.
// Usage: node tools/backtest.ts [days]   (Hyperliquid serves about 208 days of hourly candles)
// Assumptions: 4.5 bp taker fee, 1 bp slippage, 0.00125% hourly funding paid, one decision an hour
// at the close, stops checked at each hour's low. A sanity check of the rules, not a forecast.

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HOUR_MS, RACE, RISK } from '../src/config.ts';
import { decide, newMemory } from '../src/decide.ts';
import { fetchCandles } from '../src/market.ts';
import type { Candle } from '../src/market.ts';
import { computeSignal, MIN_CLOSES } from '../src/strategy.ts';

const COST = 0.00055;
const FUNDING = 0.0000125;
const RF_DAY = 0.036 / 365;
const RACE_HOURS = 168;

/** Annualised MPPM as the bounty scores it. */
export function mppm(returns: number[], gamma = 10, rf = RF_DAY): number {
  const g = returns.reduce((sum, r) => sum + ((1 + r) / (1 + rf)) ** (1 - gamma), 0) / returns.length;
  return (365 / (1 - gamma)) * Math.log(g);
}

export function replay(candles: Candle[], first: number) {
  let cash = 100_000;
  let qty = 0;
  let avgCost = 0;
  let fills = 0;
  let orders = 0;
  let memory = newMemory();
  let peak = cash;
  let maxDrawdown = 0;
  let dayOpen = cash;
  const dayReturns: number[] = [];

  const trade = (delta: number, price: number) => {
    if (delta > 0) avgCost = (avgCost * qty + delta * price) / (qty + delta);
    cash -= delta * price + Math.abs(delta) * price * COST;
    qty += delta;
    if (Math.abs(qty) < 1e-9) qty = 0;
    fills++;
    orders++;
  };

  for (let h = 0; h < RACE_HOURS; h++) {
    const candle = candles[first + h];
    const now = RACE.startMs + (h + 1) * HOUR_MS - 1;
    if (qty > 0) cash -= qty * candle.c * FUNDING;
    const signal = computeSignal(candles.slice(first + h + 1 - MIN_CLOSES, first + h + 1).map((c) => c.c), FUNDING, memory.trend);
    // An hour is several live cycles: let entries and exits run to completion inside it.
    for (let cycle = 0; cycle < 5; cycle++) {
      const stop = avgCost * (1 - RISK.stopLossPct);
      const mark = cycle === 0 && qty > 0 && candle.l <= stop ? Math.min(stop, candle.h) : candle.c;
      const equity = cash + qty * mark;
      const out = decide({ now: now + cycle * 1000, equity, qty, avgCost, mark, signal, windowFills: fills }, memory);
      memory = { ...out.memory, lastEntryAt: 0 };
      if (out.decision.kind === 'hold') break;
      if (out.decision.kind === 'close') trade(-qty, mark);
      else if (out.decision.kind === 'buy') trade(out.decision.notional / mark, mark);
      else trade(-Math.min(qty, out.decision.notional / mark), mark);
    }
    const equity = cash + qty * candle.c;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, 1 - equity / peak);
    if ((h + 1) % 24 === 0) {
      dayReturns.push(equity / dayOpen - 1);
      dayOpen = equity;
    }
  }
  const last = candles[first + RACE_HOURS - 1].c;
  return {
    ret: cash + qty * last - 100_000,
    hold: last / candles[first - 1].c - 1,
    score: mppm(dayReturns),
    maxDrawdown,
    orders,
  };
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

async function main() {
  const days = Number(process.argv[2] ?? 205);
  const candles = await fetchCandles('BTC', days * 24);
  console.log(`${candles.length} hourly candles, ${new Date(candles[0].t).toISOString().slice(0, 10)} onwards`);
  console.log('week of      bot %   hold %   maxDD %   MPPM10   orders');
  const rows = [];
  for (let first = MIN_CLOSES; first + RACE_HOURS <= candles.length; first += RACE_HOURS) {
    const r = replay(candles, first);
    rows.push(r);
    const cells = [r.ret / 1000, r.hold * 100, r.maxDrawdown * 100, r.score].map((x) => x.toFixed(2).padStart(8));
    console.log(`${new Date(candles[first].t).toISOString().slice(0, 10)} ${cells.join(' ')} ${String(r.orders).padStart(8)}`);
  }
  console.log(
    `mean bot ${mean(rows.map((r) => r.ret / 1000)).toFixed(2)}%, mean hold ${mean(rows.map((r) => r.hold * 100)).toFixed(2)}%, ` +
      `weeks above par ${rows.filter((r) => r.score > 0).length}/${rows.length}, ` +
      `worst drawdown ${Math.max(...rows.map((r) => r.maxDrawdown * 100)).toFixed(2)}%, fewest orders ${Math.min(...rows.map((r) => r.orders))}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
