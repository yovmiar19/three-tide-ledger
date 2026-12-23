# Three-Tide Ledger

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/yovmiar19/three-tide-ledger/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/yovmiar19/three-tide-ledger/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(hourly bars, 72-hour forward window, ranked by net PnL). Paper money only.

## Strategy

- **Staged entry:** an opening basket at partial exposure, then full sizing
  after a short observation stage — the window's first move is never missed
  entirely, and never bought blind at full size either.
- **Tilted basket:** every asset keeps a floor weight; volatility-normalised
  momentum (6/12/24h) plus a trend term versus a 12h EMA overweights leaders
  and underweights laggards, capped per name.
- **Dip sleeve:** assets washed out over 24h that have stabilised over the
  last 3h earn extra weight — mean reversion without catching falling knives.
- **Ballast:** low-volatility assets (WETH/JITOSOL/SOL) carry more weight
  when the regime weakens, so de-risking is gradual.
- **Regime exposure:** basket breadth and median momentum size total
  exposure; cash is a real position when breadth collapses.
- **Risk rules:** volatility-scaled trailing stops, a sharp-drop cut, an
  equity drawdown ladder, and a daily loss cap, checked hourly.
- **Execution:** rebalances every 8 hours, sells one bar before buys (sell
  proceeds cannot fund same-reply buys), small drifts ignored to save fees.

No clock, no randomness, no network: the same bars always produce the same
orders.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript).
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim.

## License

MIT — see [LICENSE](LICENSE).
