// The trading venue: predicted.gg over HTTP, and an in-memory stand-in for --dry-run.

import { setTimeout as sleep } from 'node:timers/promises';
import { INSTRUMENT, RACE } from './config.ts';

export interface Holding {
  equity: number;
  qty: number; // signed
  qtyText: string; // exactly as the venue wrote it, for a clean close
  avgCost: number;
  mark: number | null;
}

export interface OrderBody {
  client_order_id: string;
  symbol: string;
  asset_class: string;
  side: 'buy' | 'sell';
  type: 'market' | 'stop';
  qty: string;
  time_in_force: 'gtc';
  position_effect?: 'open' | 'close';
  stop_price?: string;
}

export interface VenueOrder {
  id: string;
  type: string;
  status: string;
  qty?: string;
  filled_qty?: string;
  avg_fill_price?: string;
  stop_price?: string;
  reason?: string;
}

export interface Venue {
  holding(): Promise<Holding>;
  windowFills(): Promise<number>;
  openOrders(): Promise<VenueOrder[]>;
  order(id: string): Promise<VenueOrder>;
  submit(body: OrderBody): Promise<VenueOrder>;
  cancel(id: string): Promise<void>;
  qtyDecimals(): Promise<number>;
}

export class VenueError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function num(value: unknown, name: string): number {
  const n = Number(value);
  if (value === undefined || value === null || value === '' || !Number.isFinite(n)) {
    throw new Error(`the venue sent no usable ${name}`);
  }
  return n;
}

export class HttpVenue implements Venue {
  #baseUrl: string;
  #apiKey: string;
  #retryMs: number;

  constructor(baseUrl: string, apiKey: string, retryMs = 2000) {
    this.#baseUrl = baseUrl;
    this.#apiKey = apiKey;
    this.#retryMs = retryMs;
  }

  /**
   * Retries timeouts, 429 and 5xx. That is safe for orders too: the venue answers a repeat of the
   * same client_order_id and body with the first order.
   */
  async #call(method: string, path: string, body?: object): Promise<any> {
    for (let attempt = 1; ; attempt++) {
      let wait = this.#retryMs * attempt;
      let failure: Error;
      try {
        const res = await fetch(this.#baseUrl + path, {
          method,
          redirect: 'error', // never carry the key to another host
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${this.#apiKey}`,
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(15_000),
        });
        const text = await res.text();
        if (res.ok) return text ? JSON.parse(text) : null;
        let doc: any = {};
        try {
          doc = JSON.parse(text);
        } catch {}
        const reason = doc.details?.reason ? ` (${doc.details.reason})` : '';
        failure = new VenueError(res.status, doc.code ?? 'unknown', `${method} ${path}: ${res.status} ${doc.message ?? ''}${reason}`);
        if (res.status !== 429 && res.status < 500) throw failure;
        const retryAfter = Number(res.headers.get('retry-after'));
        if (retryAfter > 0) wait = Math.min(60, retryAfter) * 1000;
      } catch (err) {
        if (err instanceof VenueError && err.status !== 429 && err.status < 500) throw err;
        failure = err as Error;
      }
      if (attempt >= 4) throw failure;
      await sleep(wait);
    }
  }

  async holding(): Promise<Holding> {
    const [account, positions] = await Promise.all([this.#call('GET', '/v1/account'), this.#call('GET', '/v1/positions')]);
    const equity = num(account.equity, 'equity');
    if (equity <= 0) throw new Error('equity is not positive');
    const p = positions.items.find((item: any) => item.symbol === INSTRUMENT.symbol);
    if (!p) return { equity, qty: 0, qtyText: '0', avgCost: 0, mark: null };
    return {
      equity,
      qty: num(p.qty, 'position qty'),
      qtyText: String(p.qty),
      avgCost: num(p.avg_cost, 'average cost'),
      mark: p.mark_price === undefined ? null : num(p.mark_price, 'mark price'),
    };
  }

  /** The race needs a few dozen fills at most, so the newest 500 always cover it. */
  async windowFills(): Promise<number> {
    const page = await this.#call('GET', '/v1/fills?limit=500');
    return page.items.filter((f: any) => {
      const at = Date.parse(f.filled_at);
      return f.symbol === INSTRUMENT.symbol && at >= RACE.startMs && at < RACE.endMs;
    }).length;
  }

  async openOrders(): Promise<VenueOrder[]> {
    const page = await this.#call('GET', `/v1/orders?status=open&limit=500&symbol=${INSTRUMENT.symbol}`);
    return page.items;
  }

  order(id: string): Promise<VenueOrder> {
    return this.#call('GET', `/v1/orders/${encodeURIComponent(id)}`);
  }

  async submit(body: OrderBody): Promise<VenueOrder> {
    return (await this.#call('POST', '/v1/orders', body)).order;
  }

  async cancel(id: string): Promise<void> {
    await this.#call('DELETE', `/v1/orders/${encodeURIComponent(id)}`);
  }

  async qtyDecimals(): Promise<number> {
    const instrument = await this.#call('GET', `/v1/instruments/${INSTRUMENT.symbol}`);
    const step = String(instrument.qty_increment);
    if (!/^(1(\.0+)?|0\.0*10*)$/.test(step)) throw new Error(`unexpected qty_increment ${step}`);
    return Math.max(0, Math.round(-Math.log10(Number(step))));
  }
}

/** Fills everything at once at the given price. For --dry-run: no network, no key, no real orders. */
export class DryVenue implements Venue {
  price: number;
  #cash = 100_000;
  #qty = 0;
  #avgCost = 0;
  #fills = 0;
  #orders: VenueOrder[] = [];

  constructor(price: number) {
    this.price = price;
  }

  async holding(): Promise<Holding> {
    const equity = this.#cash + this.#qty * this.price;
    return { equity, qty: this.#qty, qtyText: this.#qty.toFixed(5), avgCost: this.#avgCost, mark: this.#qty ? this.price : null };
  }

  async windowFills(): Promise<number> {
    return this.#fills;
  }

  async openOrders(): Promise<VenueOrder[]> {
    return this.#orders.filter((o) => o.status === 'accepted');
  }

  async order(id: string): Promise<VenueOrder> {
    const found = this.#orders.find((o) => o.id === id);
    if (!found) throw new VenueError(404, 'not_found', `no order ${id}`);
    return found;
  }

  async submit(body: OrderBody): Promise<VenueOrder> {
    const order: VenueOrder = { id: `dry_${this.#orders.length + 1}`, type: body.type, status: 'accepted', qty: body.qty, stop_price: body.stop_price };
    this.#orders.push(order);
    if (body.type === 'market') {
      const delta = Number(body.qty) * (body.side === 'buy' ? 1 : -1);
      if (delta > 0) this.#avgCost = (this.#avgCost * this.#qty + delta * this.price) / (this.#qty + delta);
      this.#cash -= delta * this.price + Math.abs(delta) * this.price * 0.00045;
      this.#qty = Number((this.#qty + delta).toFixed(8));
      this.#fills++;
      Object.assign(order, { status: 'filled', filled_qty: body.qty, avg_fill_price: String(this.price) });
    }
    return order;
  }

  async cancel(id: string): Promise<void> {
    (await this.order(id)).status = 'cancelled';
  }

  async qtyDecimals(): Promise<number> {
    return 5;
  }
}
