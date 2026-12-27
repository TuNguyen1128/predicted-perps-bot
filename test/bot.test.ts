// Runs the real bot and HTTP client against a local server that follows predicted.gg's OpenAPI contract.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { Bot, floorQty } from '../src/bot.ts';
import { readEnv } from '../src/config.ts';
import { MemoryStore } from '../src/state.ts';
import { MIN_CLOSES } from '../src/strategy.ts';
import { HttpVenue } from '../src/venue.ts';

const ORDER_FIELDS = new Set([
  'asset_class', 'client_order_id', 'extended_hours', 'limit_price', 'notional', 'position_effect',
  'qty', 'side', 'stop_price', 'symbol', 'time_in_force', 'type',
]);
const SYMBOL = 'BTC-PERP.HYPERLIQUID';
const servers: ReturnType<typeof createServer>[] = [];
after(() => servers.forEach((s) => s.close()));

async function fakeVenue() {
  const v = {
    price: 50_000, cash: 100_000, qty: 0, avg: 0, now: Date.parse('2026-12-29T12:00:00Z'),
    orders: [] as any[], fills: [] as any[], failNextPosts: 0,
    equity: () => v.cash + v.qty * v.price,
    fill(order: any) {
      const delta = Number(order.qty) * (order.side === 'buy' ? 1 : -1);
      if (delta > 0) v.avg = (v.avg * v.qty + delta * v.price) / (v.qty + delta);
      v.cash -= delta * v.price;
      v.qty = Number((v.qty + delta).toFixed(8));
      v.fills.push({ symbol: order.symbol, filled_at: new Date(v.now).toISOString() });
      Object.assign(order, { status: 'filled', filled_qty: order.qty, avg_fill_price: String(v.price) });
    },
  };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const send = (status: number, doc: object) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(doc));
    const url = new URL(req.url!, 'http://x');
    if (req.headers.authorization !== 'Bearer test-key') return send(401, { code: 'unauthorized', message: 'no' });
    const id = url.pathname.match(/^\/v1\/orders\/(.+)$/)?.[1];
    if (url.pathname === '/v1/account') return send(200, { equity: String(v.equity()) });
    if (url.pathname === '/v1/positions') {
      return send(200, { items: v.qty ? [{ symbol: SYMBOL, qty: String(v.qty), avg_cost: String(v.avg), mark_price: String(v.price) }] : [] });
    }
    if (url.pathname === '/v1/fills') return send(200, { items: v.fills, has_more: false });
    if (url.pathname.startsWith('/v1/instruments/')) return send(200, { qty_increment: '0.00001' });
    if (id && req.method === 'GET') return send(200, v.orders.find((o) => o.id === id));
    if (id && req.method === 'DELETE') {
      const order = v.orders.find((o) => o.id === id);
      if (order.status !== 'accepted') return send(409, { code: 'conflict', message: 'final' });
      order.status = 'cancelled';
      return send(200, order);
    }
    if (url.pathname === '/v1/orders' && req.method === 'GET') {
      return send(200, { items: v.orders.filter((o) => o.status === 'accepted' && o.symbol === url.searchParams.get('symbol')), has_more: false });
    }
    if (url.pathname === '/v1/orders' && req.method === 'POST') {
      const body = JSON.parse(raw);
      const repeat = v.orders.find((o) => o.client_order_id === body.client_order_id);
      if (repeat) return send(202, { order: repeat, receipt: {} });
      const unknown = Object.keys(body).filter((k) => !ORDER_FIELDS.has(k));
      if (unknown.length) return send(400, { code: 'invalid_request', message: unknown.join() });
      if (body.position_effect === 'open' && Number(body.qty) * v.price > v.equity() * 0.25) {
        return send(422, { code: 'order_refused', message: 'too big', details: { reason: 'size_cap' } });
      }
      const order = { ...body, id: `ord_${v.orders.length + 1}`, status: 'accepted' };
      v.orders.push(order);
      if (order.type === 'market') v.fill(order);
      if (v.failNextPosts > 0) { // accepted, but the answer is lost
        v.failNextPosts--;
        return send(503, { code: 'service_unavailable', message: 'again' });
      }
      return send(202, { order, receipt: {} });
    }
    send(404, { code: 'not_found', message: url.pathname });
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const venue = new HttpVenue(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'test-key', 1);
  const closes = Array.from({ length: MIN_CLOSES }, (_, i) => 50_000 * 1.0005 ** (i - MIN_CLOSES));
  const logs: string[] = [];
  const store = new MemoryStore();
  const makeBot = (commit8 = 'abcdef12') =>
    new Bot({
      venue, store, commit8, settleMs: 0, now: () => v.now,
      market: async () => ({ closes, mid: v.price, fundingHourly: 0 }),
      log: (event, data) => logs.push(JSON.stringify({ event, ...data })),
    });
  return { v, venue, store, logs, makeBot };
}

async function buildUp(f: Awaited<ReturnType<typeof fakeVenue>>, bot: Bot) {
  for (let i = 0; i < 60; i++, f.v.now += 60_000) await bot.cycle();
}

test('builds to target with valid tagged perp orders and one matching stop', async () => {
  const f = await fakeVenue();
  await buildUp(f, f.makeBot());
  assert.ok(Math.abs((f.v.qty * f.v.price) / f.v.equity() - 0.7) < 0.05);
  for (const o of f.v.orders) {
    assert.match(o.client_order_id, /^mf1\.abcdef12\.\d+$/);
    assert.equal(o.symbol, SYMBOL);
    assert.equal(o.asset_class, 'crypto');
  }
  const ns = f.v.orders.map((o) => Number(o.client_order_id.split('.')[2]));
  assert.ok(ns.every((n, i) => i === 0 || n > ns[i - 1]));
  const stops = f.v.orders.filter((o) => o.type === 'stop' && o.status === 'accepted');
  assert.equal(stops.length, 1);
  assert.equal(Number(stops[0].qty), f.v.qty);
  assert.equal(Number(stops[0].stop_price), Math.floor(f.v.avg * 0.96));
  assert.ok(!f.logs.join().includes('test-key'));
});

test('stop-loss closes everything, clears the venue stop and stays out', async () => {
  const f = await fakeVenue();
  const bot = f.makeBot();
  await buildUp(f, bot);
  f.v.price = 48_400;
  assert.equal((await bot.cycle()).kind, 'close');
  assert.equal(f.v.qty, 0);
  assert.equal(f.v.orders.filter((o) => o.status === 'accepted').length, 0);
  for (let i = 0; i < 60; i++, f.v.now += 60_000) await bot.cycle();
  assert.equal(f.v.qty, 0);
});

test('a stop that fired at the venue starts the cooldown, even across a restart', async () => {
  const f = await fakeVenue();
  await buildUp(f, f.makeBot());
  f.v.price = 47_900;
  f.v.fill(f.v.orders.find((o) => o.type === 'stop' && o.status === 'accepted'));
  const restarted = f.makeBot();
  await restarted.cycle();
  assert.ok(f.store.state.memory.cooldownUntil > f.v.now);
  assert.equal(f.v.qty, 0);
});

test('an answer lost after acceptance is retried without a second order', async () => {
  const f = await fakeVenue();
  f.v.failNextPosts = 1;
  await f.makeBot().cycle();
  assert.equal(f.v.orders.length, 1);
  assert.equal(f.v.fills.length, 1);
});

test('waits while a market order is still working, and leaves the spot bind order alone', async () => {
  const f = await fakeVenue();
  f.v.orders.push({ id: 'bind', symbol: 'BTC-USD', type: 'limit', status: 'accepted', client_order_id: 'mf1:x' });
  f.v.orders.push({ id: 'busy', symbol: SYMBOL, type: 'market', status: 'accepted', client_order_id: 'mf1.x' });
  const bot = f.makeBot();
  assert.equal((await bot.cycle()).kind, 'hold');
  f.v.orders[1].status = 'cancelled';
  assert.equal((await bot.cycle()).kind, 'buy');
  assert.equal(f.v.orders[0].status, 'accepted');
});

test('quantities round down; the environment is checked', () => {
  assert.equal(floorQty(0.123456789, 5), '0.12345');
  assert.equal(floorQty(0.4, 5), '0.40000');
  assert.throws(() => readEnv({ RACE_COMMIT8: 'abcdef12' }, false), /CT_API_KEY/);
  assert.throws(() => readEnv({ CT_API_KEY: 'k', RACE_COMMIT8: 'main' }, false), /RACE_COMMIT8/);
  const insecure = { CT_API_KEY: 'k', RACE_COMMIT8: 'abcdef12', PREDICTED_API_URL: 'http://example.com' };
  assert.throws(() => readEnv(insecure, false), /https/);
});
