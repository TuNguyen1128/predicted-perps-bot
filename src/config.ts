// Every tunable number of the bot in one place. All fractions are of account equity unless noted.

export const HOUR_MS = 3_600_000;

export const RACE = {
  startMs: Date.parse('2026-12-26T23:48:00Z'),
  endMs: Date.parse('2027-01-02T23:48:00Z'),
};

export const INSTRUMENT = {
  symbol: 'BTC-PERP.HYPERLIQUID',
  coin: 'BTC',
  assetClass: 'crypto',
};

export const STRATEGY = {
  // Trend filter, on completed hourly closes.
  // Slow averages and a wide band: 24h/96h with 0.3% whipsawed more on BTC, ETH and SOL alike.
  fastEmaHours: 48,
  slowEmaHours: 200,
  trendBand: 0.01, // hysteresis: a trend flag flips only this far past the line
  // Exposure by trend score: 0 = both filters down, 1 = mixed, 2 = both up.
  exposureByScore: [0, 0.5, 0.7] as const,
  // Above this daily volatility the exposure is held at the bottom of the range.
  highDailyVol: 0.035,
  volLookbackHours: 72,
  // Annualised funding a long pays: past the first, exposure is capped low; past the second, flat.
  fundingCapApr: 0.4,
  fundingExitApr: 1.0,
};

export const RISK = {
  maxLeverage: 2, // hard ceiling, far above the 0.7 the strategy asks for
  maxOrderFrac: 0.2, // venue refuses opening orders over 0.25
  rebalanceBand: 0.05, // ignore smaller gaps between target and position
  minSecondsBetweenEntries: 600,
  stopLossPct: 0.03, // bot-side stop, below average cost
  venueStopPct: 0.04, // resting stop order at the venue, for when the bot or its host is down
  stopCooldownHours: 12,
  dailyLossPct: 0.025, // from the UTC day's opening equity: go flat until the next UTC day
};

export const PACER = {
  minFills: 10, // the bounty's gate
  goalFills: 14, // paced evenly over the race, so the gate has a margin
  nudgeFrac: 0.03, // size of one pacing trade
  minGapHours: 2,
  lateGapHours: 0.5, // in the last 24 hours, while still under minFills
};

export interface Env {
  baseUrl: string;
  apiKey: string;
  commit8: string;
  pollSec: number;
  statePath: string;
}

export function readEnv(env: NodeJS.ProcessEnv, dryRun: boolean): Env {
  const apiKey = env.CT_API_KEY?.trim() ?? '';
  const commit8 = (env.RACE_COMMIT8?.trim() ?? (dryRun ? '00000000' : '')).toLowerCase();
  if (!dryRun && !apiKey) throw new Error('CT_API_KEY is not set');
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex characters of the submitted commit');
  }
  const baseUrl = (env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const url = new URL(baseUrl);
  if (url.protocol !== 'https:' && url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
    throw new Error('PREDICTED_API_URL must be https, so the API key is never sent in the clear');
  }
  const poll = Number(env.POLL_INTERVAL_SEC ?? 30);
  return {
    baseUrl,
    apiKey,
    commit8,
    pollSec: Number.isFinite(poll) ? Math.min(300, Math.max(10, poll)) : 30,
    statePath: env.STATE_PATH?.trim() || 'state/bot.json',
  };
}
