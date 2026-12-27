# BTC trend perps bot

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/TuNguyen1128/predicted-perps-bot/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/TuNguyen1128/predicted-perps-bot/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

A conservative, long-biased BTC perpetuals bot that trades a paper account on [predicted.gg](https://predicted.gg)
for the make.fun bounty [predicted-perps-week-01](https://make.fun/bounty/predicted-perps-week-01).
TypeScript on Node 22.18 or later, no dependencies, no build step. No real money is involved.

## How it trades

Only `BTC-PERP.HYPERLIQUID`, long or flat, never short.

| Part | Rule |
| --- | --- |
| Trend filter | On completed hourly closes: price against its 200h average, and the 48h average against the 200h. Each flips only 1% past the line. |
| Exposure | Both up: 70% of equity. Mixed: 50%. Both down: flat. |
| Volatility | Above 3.5% a day, exposure is capped at 50%. |
| Funding | Above 40% a year, capped at 50%. Above 100%, flat. |
| Order size | At most 20% of equity per order (the venue's limit is 25%), entries at least 10 minutes apart. |
| Leverage | The strategy never asks for more than 0.7x. The code has a hard ceiling of 2x. |
| Stop-loss | Closes everything 3% below average cost, then stays out for 12 hours. |
| Venue stop | A resting stop order 4% below cost, for when the bot or its host is down. |
| Daily brake | Down 2.5% from the UTC day's opening equity: flat until the next UTC day. |
| Fill pacing | The race needs 10 fills. If fills fall behind an even pace towards 14, the bot trades 3% of equity, at most every 2 hours. |

Stops and the daily brake use the venue's own prices, so they keep working if the market data source fails.
Outside the race window the bot opens nothing, because a fill before the race disqualifies the entry.

Prices, candles and funding come from Hyperliquid's public API, since predicted.gg serves no quotes.

## What to expect

`npm run backtest` replays the same decision code over about 200 days of hourly candles. On 27 December 2026,
over 25 back-to-back weeks:

| | Bot | Holding BTC |
| --- | --- | --- |
| Mean weekly return | +0.19% | -0.83% |
| Weeks scoring above par (needed for a paid place) | 5 of 25 | |
| Largest drawdown inside a week | 4.9% | |

The rules cut losses in falling weeks well. They do not have a proven edge: most weeks end slightly below par, and one
strong week in August supplies more than all of the average gain. The filter lengths were chosen on this same data, so
the live result may well be worse. Paper fills in the replay assume 4.5 bp fees and 1 bp slippage.

## Run it

```sh
npm test            # unit tests and a mock venue
npm run backtest    # needs network, no key
npm run dry-run     # live prices, simulated account, no key, no orders sent
npm run bot         # live paper trading
```

The live bot reads its settings from the environment only:

| Variable | Meaning |
| --- | --- |
| `CT_API_KEY` | predicted.gg agent key. Required. Never commit it. |
| `RACE_COMMIT8` | First 8 characters of the submitted commit. Required. Tags every order `mf1.<commit8>.<n>`. |
| `POLL_INTERVAL_SEC` | Seconds between cycles, default 30. |
| `STATE_PATH` | State file, default `state/bot.json`. |
| `PREDICTED_API_URL` | Default `https://api.predicted.gg`. |

### On a Linux server, around the clock

With the repository in `/opt/perps-bot` and Node 22.18 or later at `/usr/bin/node`:

```sh
sudo install -m 600 /dev/null /etc/perps-bot.env
sudoedit /etc/perps-bot.env      # CT_API_KEY=...  and  RACE_COMMIT8=...
sudo cp deploy/perps-bot.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now perps-bot
journalctl -u perps-bot -f       # one JSON line per event
```

Run exactly one copy per agent: two would trade against each other. The state file holds the cooldown, the daily brake
and the order counter, so keep it across restarts. When the race ends the bot opens nothing more, but leaves any open
position and its stop in place.

## Layout

- `main.ts`: sandbox entrypoint. Checks `PREDICTED.json` and copies it to `/output/PREDICTED.json`.
- `src/config.ts`: every tunable number. `src/strategy.ts`: the signal. `src/decide.ts`: the decision, shared by the bot, tests and backtest.
- `src/bot.ts`: the live loop. `src/venue.ts`: predicted.gg client. `src/market.ts`: Hyperliquid data. `src/state.ts`: saved state.
- `node/bind.mjs`: the bounty kit's bind helper, unchanged. `CHECKLIST.md`: steps to enter the race.

MIT licensed.
