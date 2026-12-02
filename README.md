[![Competition](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Rank](https://make.fun/badge/btc-race-24h-20261201-1800/hqnsyhrn/btc-race-24h-20261201-1800-v1/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Reward](https://make.fun/badge/btc-race-24h-20261201-1800/hqnsyhrn/btc-race-24h-20261201-1800-v1/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

# DipRider — BTC Race 24h Bot

Full-size dip-buy bot for the make.fun bounty "Race a BTC trading bot live
for 24 hours". It trades cbBTC against USDC on 1-minute on-chain bars with
$1,000 of paper money.

## Strategy

- **Entry:** arm when the close falls 0.9% below the rolling 120-bar high,
  then buy the moment the close reclaims 0.2% off the trough. The buy
  spends all cash (100% of equity) and fills at the next bar's open.
- **Exit:** bank half the position at +4% over the entry fill (measured
  from the fill, which pays slippage plus impact above the open), then let
  the runner ride a 2% trailing stop from its peak close, with no ceiling,
  plus a 1.5% stop-loss from the entry fill. After a full exit the bot sits
  out 30 bars. An arm that never bounces within 2 hours is dropped as stale.
- **Rules:** long only, one open position, deterministic — integer math on
  bars and fills only, no clock, no randomness, no environment.

## Grade locally

```sh
node cli/makefun.mjs grade-local --kit . --bot <repository> --driver process
```
