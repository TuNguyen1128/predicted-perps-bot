// Market data from Hyperliquid's public API (no key). predicted.gg itself serves no quotes.

import { HOUR_MS } from './config.ts';

const INFO_URL = 'https://api.hyperliquid.xyz/info';

export interface MarketData {
  closes: number[]; // completed hourly candles, oldest first
  mid: number;
  fundingHourly: number;
}

export interface Candle {
  t: number;
  h: number;
  l: number;
  c: number;
}

async function info(body: object): Promise<any> {
  const res = await fetch(INFO_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid answered HTTP ${res.status}`);
  return res.json();
}

export async function fetchCandles(coin: string, hours: number, now = Date.now()): Promise<Candle[]> {
  const rows = await info({
    type: 'candleSnapshot',
    req: { coin, interval: '1h', startTime: now - hours * HOUR_MS, endTime: now },
  });
  return rows
    .map((r: any) => ({ t: Number(r.t), h: Number(r.h), l: Number(r.l), c: Number(r.c) }))
    .filter((r: Candle) => r.t + HOUR_MS <= now); // drop the candle still forming
}

export async function fetchMarket(coin: string, hours: number, now = Date.now()): Promise<MarketData> {
  const [candles, [meta, contexts]] = await Promise.all([
    fetchCandles(coin, hours, now),
    info({ type: 'metaAndAssetCtxs' }),
  ]);
  const newest = candles.at(-1);
  if (!newest || now - (newest.t + HOUR_MS) > 2 * HOUR_MS) throw new Error('hourly candles are stale');
  const context = contexts[meta.universe.findIndex((u: any) => u.name === coin)];
  const mid = Number(context?.midPx);
  const fundingHourly = Number(context?.funding);
  if (!(mid > 0) || !Number.isFinite(fundingHourly)) throw new Error(`no usable price or funding for ${coin}`);
  if (candles.some((c) => !(c.c > 0))) throw new Error('a candle has no valid close');
  return { closes: candles.map((c) => c.c), mid, fundingHourly };
}
