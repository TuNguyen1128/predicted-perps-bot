// One decision per cycle, from an account snapshot, a signal and the bot's memory.
// Pure: the live bot, the tests and the backtest all run this same function.
// Order of authority: hard exits, then the race window, then the trend target, then fill pacing.

import { HOUR_MS, PACER, RACE, RISK } from './config.ts';
import type { Signal, TrendFlags } from './strategy.ts';

export interface Snapshot {
  now: number;
  equity: number;
  qty: number; // signed
  avgCost: number;
  mark: number;
  signal: Signal | null; // null while market data is missing or stale
  windowFills: number;
}

export interface Memory {
  day: string;
  dayOpenEquity: number;
  brakeDay: string; // the UTC day the daily brake fired on
  cooldownUntil: number;
  lastEntryAt: number;
  lastNudgeAt: number;
  trend?: TrendFlags;
}

export type Decision =
  | { kind: 'hold'; reason: string }
  | { kind: 'close'; reason: string }
  | { kind: 'buy' | 'sell'; notional: number; reason: string };

export function newMemory(): Memory {
  return { day: '', dayOpenEquity: 0, brakeDay: '', cooldownUntil: 0, lastEntryAt: 0, lastNudgeAt: 0 };
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const pct = (x: number) => `${(x * 100).toFixed(2)}%`;

/** How many fills an evenly paced race would have by now. */
export function pacedFills(now: number): number {
  const done = (now - RACE.startMs) / (RACE.endMs - RACE.startMs);
  return Math.floor(PACER.goalFills * Math.min(1, Math.max(0, done)));
}

export function decide(s: Snapshot, memory: Memory): { decision: Decision; memory: Memory } {
  const mem: Memory = { ...memory };
  const result = (decision: Decision) => ({ decision, memory: mem });

  const day = utcDay(s.now);
  if (mem.day !== day) {
    mem.day = day;
    mem.dayOpenEquity = s.equity;
  }
  if (s.signal) mem.trend = { priceUp: s.signal.priceUp, fastUp: s.signal.fastUp };

  // 1. Hard exits. They need only the venue's own figures, so they work with no market data.
  if (s.qty < 0) return result({ kind: 'close', reason: 'unexpected short position' });
  const dayReturn = s.equity / mem.dayOpenEquity - 1;
  if (dayReturn <= -RISK.dailyLossPct) mem.brakeDay = day;
  const braked = mem.brakeDay === day;
  if (s.qty > 0) {
    if (braked) return result({ kind: 'close', reason: `daily brake, day return ${pct(dayReturn)}` });
    const fromCost = s.mark / s.avgCost - 1;
    if (fromCost <= -RISK.stopLossPct) {
      mem.cooldownUntil = s.now + RISK.stopCooldownHours * HOUR_MS;
      return result({ kind: 'close', reason: `stop-loss, ${pct(fromCost)} from cost` });
    }
  }

  // 2. A fill before the race fails the entry outright, so nothing opens outside the window.
  if (s.now < RACE.startMs || s.now >= RACE.endMs) return result({ kind: 'hold', reason: 'outside the race window' });
  if (!s.signal) return result({ kind: 'hold', reason: 'no fresh market data' });

  // 3. Move towards the trend target.
  const halted = braked || s.now < mem.cooldownUntil;
  const target = halted ? 0 : Math.min(s.signal.exposure, RISK.maxLeverage);
  const current = (s.qty * s.mark) / s.equity;
  const gap = target - current;
  if (target === 0 && s.qty > 0) return result({ kind: 'close', reason: `target flat, score ${s.signal.score}` });
  if (gap <= -RISK.rebalanceBand) {
    return result({ kind: 'sell', notional: -gap * s.equity, reason: `reduce to ${pct(target)}` });
  }
  if (gap >= RISK.rebalanceBand) {
    if (s.now - mem.lastEntryAt < RISK.minSecondsBetweenEntries * 1000) {
      return result({ kind: 'hold', reason: 'spacing entries' });
    }
    mem.lastEntryAt = s.now;
    const notional = Math.min(gap, RISK.maxOrderFrac) * s.equity;
    return result({ kind: 'buy', notional, reason: `build to ${pct(target)}` });
  }

  // 4. On target. If fills are behind pace, trade a small amount inside the rebalance band.
  const late = RACE.endMs - s.now < 24 * HOUR_MS && s.windowFills < PACER.minFills;
  const gapHours = late ? PACER.lateGapHours : PACER.minGapHours;
  const behind = s.windowFills < pacedFills(s.now) || late;
  if (behind && (!halted || late) && s.now - mem.lastNudgeAt >= gapHours * HOUR_MS) {
    mem.lastNudgeAt = s.now;
    const side = s.qty > 0 && gap <= 0 ? 'sell' : 'buy';
    return result({ kind: side, notional: PACER.nudgeFrac * s.equity, reason: `pacing, ${s.windowFills} fills` });
  }
  return result({ kind: 'hold', reason: halted ? 'halted' : 'on target' });
}
