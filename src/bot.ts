// Live loop. Run: node src/bot.ts   (add --dry-run for a simulated account, --once for one cycle)
// Each cycle: read the account, refresh the signal, decide, trade, keep the venue stop in line.

import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { HOUR_MS, INSTRUMENT, RACE, RISK, readEnv } from './config.ts';
import { decide } from './decide.ts';
import type { Decision } from './decide.ts';
import { fetchMarket } from './market.ts';
import type { MarketData } from './market.ts';
import { FileStore, MemoryStore } from './state.ts';
import type { State, StateStore } from './state.ts';
import { computeSignal, MIN_CLOSES } from './strategy.ts';
import type { Signal } from './strategy.ts';
import { DryVenue, HttpVenue, VenueError } from './venue.ts';
import type { Holding, OrderBody, Venue, VenueOrder } from './venue.ts';

const MARKET_REFRESH_MS = 60_000;
const SIGNAL_MAX_AGE_MS = 30 * 60_000;
const FINAL = new Set(['filled', 'cancelled', 'rejected', 'expired']);

export interface BotOptions {
  venue: Venue;
  market: () => Promise<MarketData>;
  store: StateStore;
  commit8: string;
  now?: () => number;
  settleMs?: number; // how long a venue action needs to take effect
  log?: (event: string, data?: object) => void;
}

function logLine(event: string, data: object = {}): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data }));
}

export function floorQty(qty: number, decimals: number): string {
  const scale = 10 ** decimals;
  return (Math.floor(qty * scale + 1e-6) / scale).toFixed(decimals);
}

export class Bot {
  #venue: Venue;
  #market: () => Promise<MarketData>;
  #store: StateStore;
  #commit8: string;
  #now: () => number;
  #settleMs: number;
  #log: (event: string, data?: object) => void;
  #state: State;
  #signal: { value: Signal; mid: number; at: number } | null = null;
  #marketTriedAt = 0;
  #decimals: number | null = null;

  constructor(options: BotOptions) {
    this.#venue = options.venue;
    this.#market = options.market;
    this.#store = options.store;
    this.#commit8 = options.commit8;
    this.#now = options.now ?? Date.now;
    this.#settleMs = options.settleMs ?? 1500;
    this.#log = options.log ?? logLine;
    this.#state = this.#store.load();
  }

  async cycle(): Promise<Decision> {
    const [holding, windowFills, open] = await Promise.all([
      this.#venue.holding(),
      this.#venue.windowFills(),
      this.#venue.openOrders(),
    ]);
    await this.#refreshSignal();
    await this.#noticeStopFill(holding, open);

    // One order at a time: acting on a position that is still changing could trade it twice.
    if (open.some((o) => o.type !== 'stop')) return this.#hold('an order is still working');

    const fresh = this.#signal && this.#now() - this.#signal.at <= SIGNAL_MAX_AGE_MS ? this.#signal : null;
    const mark = holding.mark ?? fresh?.mid ?? holding.avgCost;
    const { decision, memory } = decide(
      {
        now: this.#now(),
        equity: holding.equity,
        qty: holding.qty,
        avgCost: holding.avgCost,
        mark,
        signal: fresh?.value ?? null,
        windowFills,
      },
      this.#state.memory,
    );
    this.#state.memory = memory;
    this.#save();
    this.#log('cycle', {
      equity: holding.equity,
      qty: holding.qty,
      mark,
      fills: windowFills,
      score: fresh?.value.score,
      target: fresh?.value.exposure,
      decision: decision.kind,
      reason: decision.reason,
    });

    if (decision.kind === 'hold') await this.#syncStop(holding, open);
    else await this.#trade(decision, holding, open, mark);
    return decision;
  }

  #hold(reason: string): Decision {
    this.#log('cycle', { decision: 'hold', reason });
    return { kind: 'hold', reason };
  }

  #save(): void {
    this.#store.save(this.#state);
  }

  async #refreshSignal(): Promise<void> {
    if (this.#now() - this.#marketTriedAt < MARKET_REFRESH_MS) return;
    this.#marketTriedAt = this.#now();
    try {
      const data = await this.#market();
      const value = computeSignal(data.closes, data.fundingHourly, this.#state.memory.trend);
      this.#signal = { value, mid: data.mid, at: this.#now() };
    } catch (err) {
      this.#log('market_data_failed', { error: (err as Error).message });
    }
  }

  /** If the venue stop closed the position on its own, start the same cooldown the bot's stop would. */
  async #noticeStopFill(holding: Holding, open: VenueOrder[]): Promise<void> {
    const id = this.#state.stopOrderId;
    if (!id || open.some((o) => o.id === id)) return;
    const stop = await this.#venue.order(id);
    if (!FINAL.has(stop.status)) return;
    if (stop.status === 'filled') {
      this.#state.memory.cooldownUntil = this.#now() + RISK.stopCooldownHours * HOUR_MS;
      this.#log('venue_stop_filled', { id, qtyLeft: holding.qty });
    }
    this.#state.stopOrderId = '';
    this.#save();
  }

  async #trade(decision: Exclude<Decision, { kind: 'hold' }>, holding: Holding, open: VenueOrder[], mark: number): Promise<void> {
    const reducing = decision.kind !== 'buy';
    if (reducing && open.length > 0) {
      // The resting stop is for the whole position; clear it so the two sells cannot add up to a short.
      await this.#cancel(open);
      await sleep(this.#settleMs);
      const after = await this.#venue.holding();
      if (after.qtyText !== holding.qtyText) return this.#log('position_moved', { from: holding.qtyText, to: after.qtyText });
    }

    let qty: string;
    if (decision.kind === 'close') {
      qty = holding.qtyText.replace(/^-/, '');
    } else {
      this.#decimals ??= await this.#venue.qtyDecimals();
      const wanted = decision.notional / mark;
      qty = floorQty(reducing ? Math.min(wanted, holding.qty) : wanted, this.#decimals);
      if (Number(qty) <= 0) return this.#log('order_too_small', { reason: decision.reason });
    }
    const side = decision.kind === 'buy' || holding.qty < 0 ? 'buy' : 'sell';
    const sent = await this.#submit({ side, type: 'market', qty, position_effect: reducing ? 'close' : 'open' }, decision.reason);
    if (!sent) return;

    let order = sent;
    for (let i = 0; i < 5 && !FINAL.has(order.status); i++) {
      await sleep(this.#settleMs);
      order = await this.#venue.order(order.id);
    }
    this.#log('order_result', { id: order.id, status: order.status, filled: order.filled_qty, price: order.avg_fill_price, why: order.reason });
  }

  /** Keep exactly one stop, for the whole position, below the bot's own stop level. */
  async #syncStop(holding: Holding, open: VenueOrder[]): Promise<void> {
    // Whole dollars satisfy Hyperliquid's price rule at any BTC price.
    const price = Math.floor(holding.avgCost * (1 - RISK.venueStopPct));
    const good = open.filter(
      (o) => holding.qty > 0 && Number(o.qty) === holding.qty && Math.abs(Number(o.stop_price) / price - 1) < 0.002,
    );
    const stale = open.filter((o) => o !== good[0]);
    if (stale.length > 0) return this.#cancel(stale); // the replacement goes in next cycle
    if (good.length > 0 || holding.qty <= 0 || this.#now() >= RACE.endMs) return;
    const stop = await this.#submit(
      { side: 'sell', type: 'stop', qty: holding.qtyText, stop_price: String(price), position_effect: 'close' },
      'protective stop',
    );
    if (stop) {
      this.#state.stopOrderId = stop.id;
      this.#save();
    }
  }

  async #cancel(orders: VenueOrder[]): Promise<void> {
    for (const order of orders) {
      try {
        await this.#venue.cancel(order.id);
        this.#log('cancelled', { id: order.id });
      } catch (err) {
        // 409: it is already final. The next cycle reads what happened.
        if (!(err instanceof VenueError && err.status === 409)) throw err;
      }
    }
  }

  async #submit(
    part: Pick<OrderBody, 'side' | 'type' | 'qty' | 'position_effect' | 'stop_price'>,
    reason: string,
  ): Promise<VenueOrder | null> {
    // Saved before sending, and never below the clock, so an id is not reused even if the state is lost.
    this.#state.orderSeq = Math.max(this.#state.orderSeq + 1, Math.floor(this.#now() / 1000));
    this.#save();
    const body: OrderBody = {
      client_order_id: `mf1.${this.#commit8}.${this.#state.orderSeq}`,
      symbol: INSTRUMENT.symbol,
      asset_class: INSTRUMENT.assetClass,
      time_in_force: 'gtc',
      ...part,
    };
    try {
      const order = await this.#venue.submit(body);
      this.#log('order', { ...body, reason, id: order.id, status: order.status });
      return order;
    } catch (err) {
      if (!(err instanceof VenueError)) throw err;
      this.#log('order_refused', { ...body, reason, error: err.message });
      return null;
    }
  }
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const once = process.argv.includes('--once');
  const env = readEnv(process.env, dryRun);
  const market = () => fetchMarket(INSTRUMENT.coin, MIN_CLOSES + 48);

  let bot: Bot;
  if (dryRun) {
    const venue = new DryVenue((await market()).mid);
    const pricedMarket = async () => {
      const data = await market();
      venue.price = data.mid;
      return data;
    };
    bot = new Bot({ venue, market: pricedMarket, store: new MemoryStore(), commit8: env.commit8, settleMs: 0 });
  } else {
    bot = new Bot({ venue: new HttpVenue(env.baseUrl, env.apiKey), market, store: new FileStore(env.statePath), commit8: env.commit8 });
  }
  logLine('start', { dryRun, commit8: env.commit8, pollSec: env.pollSec, symbol: INSTRUMENT.symbol });

  let stopping = false;
  const wake = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      stopping = true;
      wake.abort();
    });
  }
  while (!stopping) {
    try {
      await bot.cycle();
    } catch (err) {
      logLine('cycle_failed', { error: (err as Error).message });
    }
    if (once) break;
    await sleep(env.pollSec * 1000, undefined, { signal: wake.signal }).catch(() => {});
  }
  logLine('stop', {});
}

// import.meta.main is not in every Node 22 release, so compare paths.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error((err as Error).message);
    process.exitCode = 1;
  });
}
