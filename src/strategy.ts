// Trend filter: hourly closes and funding in, target long exposure out. Pure functions only.

import { STRATEGY } from './config.ts';

export interface TrendFlags {
  priceUp: boolean; // price is above the slow average
  fastUp: boolean; // fast average is above the slow average
}

export interface Signal extends TrendFlags {
  score: 0 | 1 | 2;
  dailyVol: number;
  fundingApr: number;
  exposure: number;
}

export const MIN_CLOSES = STRATEGY.slowEmaHours * 3;

export function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out += k * (values[i] - out);
  return out;
}

export function dailyVolatility(closes: number[], lookback: number): number {
  const tail = closes.slice(-(lookback + 1));
  let sum = 0;
  for (let i = 1; i < tail.length; i++) sum += Math.log(tail[i] / tail[i - 1]) ** 2;
  return Math.sqrt((sum / (tail.length - 1)) * 24);
}

/** A flag keeps its last value until the ratio is a full band past the line. */
function flip(previous: boolean | undefined, ratio: number): boolean {
  if (ratio > STRATEGY.trendBand) return true;
  if (ratio < -STRATEGY.trendBand) return false;
  return previous ?? ratio > 0;
}

export function computeSignal(closes: number[], fundingHourly: number, previous?: TrendFlags): Signal {
  if (closes.length < MIN_CLOSES) throw new Error(`need ${MIN_CLOSES} hourly closes, have ${closes.length}`);
  const last = closes[closes.length - 1];
  const fast = ema(closes, STRATEGY.fastEmaHours);
  const slow = ema(closes, STRATEGY.slowEmaHours);
  const priceUp = flip(previous?.priceUp, last / slow - 1);
  const fastUp = flip(previous?.fastUp, fast / slow - 1);
  const score = (Number(priceUp) + Number(fastUp)) as 0 | 1 | 2;

  const dailyVol = dailyVolatility(closes, STRATEGY.volLookbackHours);
  const fundingApr = fundingHourly * 24 * 365;
  const low = STRATEGY.exposureByScore[1];
  let exposure: number = STRATEGY.exposureByScore[score];
  if (dailyVol > STRATEGY.highDailyVol) exposure = Math.min(exposure, low);
  if (fundingApr > STRATEGY.fundingCapApr) exposure = Math.min(exposure, low);
  if (fundingApr > STRATEGY.fundingExitApr) exposure = 0;
  return { priceUp, fastUp, score, dailyVol, fundingApr, exposure };
}
