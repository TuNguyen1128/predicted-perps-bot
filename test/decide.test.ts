import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HOUR_MS, PACER, RACE, RISK } from '../src/config.ts';
import { decide, newMemory, pacedFills } from '../src/decide.ts';
import type { Memory, Snapshot } from '../src/decide.ts';
import { computeSignal, MIN_CLOSES } from '../src/strategy.ts';
import type { Signal } from '../src/strategy.ts';

const T0 = Date.parse('2026-12-29T12:00:00Z');
const up: Signal = { priceUp: true, fastUp: true, score: 2, dailyVol: 0.02, fundingApr: 0.1, exposure: 0.7 };
const down: Signal = { ...up, priceUp: false, fastUp: false, score: 0, exposure: 0 };

const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
  now: T0, equity: 100_000, qty: 0, avgCost: 0, mark: 50_000, signal: up, windowFills: 99, ...over,
});
const today = (over: Partial<Memory> = {}): Memory => ({ ...newMemory(), day: '2026-12-29', dayOpenEquity: 100_000, ...over });

test('builds the position in capped, spaced slices', () => {
  const first = decide(snap(), today());
  assert.equal(first.decision.kind, 'buy');
  assert.ok(first.decision.kind === 'buy' && first.decision.notional === RISK.maxOrderFrac * 100_000);
  assert.ok(RISK.maxOrderFrac < 0.25);
  const soon = decide(snap({ now: T0 + 60_000, qty: 0.4, avgCost: 50_000 }), first.memory);
  assert.equal(soon.decision.kind, 'hold');
  const later = decide(snap({ now: T0 + 601_000, qty: 0.4, avgCost: 50_000 }), first.memory);
  assert.equal(later.decision.kind, 'buy');
});

test('never sells more than the gap and holds inside the band', () => {
  assert.equal(decide(snap({ qty: 1.36, avgCost: 50_000 }), today()).decision.kind, 'hold');
  const { decision } = decide(snap({ qty: 1.6, avgCost: 50_000 }), today());
  assert.ok(decision.kind === 'sell' && Math.abs(decision.notional - 10_000) < 1);
});

test('stop-loss closes, works without market data, and starts a cooldown', () => {
  const held = { qty: 1.4, avgCost: 50_000, mark: 48_400, equity: 98_000 };
  const { decision, memory } = decide(snap({ ...held, signal: null }), today());
  assert.equal(decision.kind, 'close');
  assert.equal(memory.cooldownUntil, T0 + RISK.stopCooldownHours * HOUR_MS);
  assert.equal(decide(snap({ now: T0 + HOUR_MS, equity: 98_000 }), memory).decision.kind, 'hold');
  const after = snap({ now: T0 + (RISK.stopCooldownHours + 1) * HOUR_MS, equity: 98_000 });
  assert.equal(decide(after, memory).decision.kind, 'buy');
});

test('daily brake flattens and lasts until the next UTC day', () => {
  const { decision, memory } = decide(snap({ qty: 1.4, avgCost: 50_000, mark: 49_000, equity: 97_400 }), today());
  assert.equal(decision.kind, 'close');
  const recovered = decide(snap({ now: T0 + 11 * HOUR_MS, equity: 99_900 }), memory);
  assert.equal(recovered.decision.kind, 'hold');
  const nextDay = decide(snap({ now: T0 + 12 * HOUR_MS, equity: 97_400 }), memory);
  assert.equal(nextDay.decision.kind, 'buy');
  assert.equal(nextDay.memory.dayOpenEquity, 97_400);
});

test('opens nothing outside the race window or without data', () => {
  for (const now of [RACE.startMs - 1, RACE.endMs]) {
    assert.equal(decide(snap({ now, windowFills: 0 }), newMemory()).decision.kind, 'hold');
  }
  assert.equal(decide(snap({ signal: null, windowFills: 0 }), today()).decision.kind, 'hold');
});

test('closes a short it should never have', () => {
  assert.equal(decide(snap({ qty: -0.1, avgCost: 50_000 }), today()).decision.kind, 'close');
});

test('goes flat in a downtrend', () => {
  assert.equal(decide(snap({ qty: 1.4, avgCost: 50_000, signal: down }), today()).decision.kind, 'close');
  assert.equal(decide(snap({ signal: down }), today()).decision.kind, 'hold');
});

test('a race spent flat or on target still passes the fill gate, without overtrading', () => {
  for (const signal of [up, down]) {
    let memory = newMemory();
    let [qty, fills] = [0, 0];
    for (let now = RACE.startMs; now < RACE.endMs; now += 60_000) {
      const out = decide(snap({ now, qty, avgCost: 50_000, signal, windowFills: fills }), memory);
      memory = out.memory;
      if (out.decision.kind === 'hold') continue;
      fills++;
      if (out.decision.kind === 'close') qty = 0;
      else qty += ((out.decision.kind === 'buy' ? 1 : -1) * out.decision.notional) / 50_000;
      assert.ok(qty >= 0 && (qty * 50_000) / 100_000 <= 0.76);
    }
    assert.ok(fills >= PACER.minFills && fills <= PACER.goalFills + 2, `${fills} fills`);
  }
  assert.equal(pacedFills(RACE.startMs - 1), 0);
  assert.equal(pacedFills(RACE.endMs), PACER.goalFills);
});

test('a late start still reaches the fill gate', () => {
  let memory = newMemory();
  let [qty, fills] = [0, 0];
  for (let now = RACE.endMs - 8 * HOUR_MS; now < RACE.endMs; now += 60_000) {
    const out = decide(snap({ now, qty, avgCost: 50_000, signal: down, windowFills: fills }), memory);
    memory = out.memory;
    if (out.decision.kind === 'hold') continue;
    fills++;
    qty = out.decision.kind === 'buy' ? out.decision.notional / 50_000 : 0;
  }
  assert.ok(fills >= PACER.minFills, `${fills} fills`);
});

test('signal: trend sets exposure; volatility and funding only lower it', () => {
  const ramp = (step: number) => Array.from({ length: MIN_CLOSES }, (_, i) => 50_000 * (1 + step) ** i);
  assert.equal(computeSignal(ramp(0.0005), 0.0000125).exposure, 0.7);
  assert.equal(computeSignal(ramp(-0.0005), 0.0000125).exposure, 0);
  assert.equal(computeSignal(ramp(0.0005), 0.6 / 8760).exposure, 0.5);
  assert.equal(computeSignal(ramp(0.0005), 1.2 / 8760).exposure, 0);
  const wild = ramp(0.0005).map((c, i) => c * (i % 2 ? 1.01 : 1));
  assert.equal(computeSignal(wild, 0).exposure, 0.5);
  assert.throws(() => computeSignal([1, 2, 3], 0));
});

test('signal: a flag inside the band keeps its previous value', () => {
  const flat = Array.from({ length: MIN_CLOSES }, () => 50_000);
  assert.equal(computeSignal(flat, 0, { priceUp: true, fastUp: true }).score, 2);
  assert.equal(computeSignal(flat, 0, { priceUp: false, fastUp: false }).score, 0);
});
