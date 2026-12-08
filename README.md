# Pump.fun 6H Paper Bot Sprint

[![Competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/vickyair1/pump-fun-6h-paper-bot-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/vickyair1/pump-fun-6h-paper-bot-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Entry for the make.fun bounty [Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) — a deterministic paper-trading bot for the `pumpfun-replay/v2` harness. Score is net PnL in lamports over a blind six-hour pump.fun tape, with a guardrail of at least a 0.01 SOL round trip on at least 20 coins and maximum drawdown at most 50%.

## Strategy

Three sleeves share one position manager (five open positions at most, every order sized at the harness per-batch cap of 1% of real reserve):

- **Launch pyramid** — a fresh curve (age ≤ 8 slots) with at least 5 trades from at least 5 distinct buyers, a creator who bought 0.25–1.9 SOL and has sold at most 5% of it, real reserve 5–120 SOL, positive 5-slot net flow, no single buy dominating early volume (largest buy ≤ 35% of buy volume), and at most 0.2 SOL of sells so far. The position pyramids with cap-sized adds while it is not under water, and keeps adding through the first 45 slots even slightly under water, up to a stake cap of 60% of current equity (floor 3 SOL, hard cap 6 SOL).
- **Completion ride** — curves whose real reserve has reached 35–78 SOL (on the way to graduation) with at least 8 buyers and returning inflow. These bank quickly: +14% blended take-profit, −18% stop, 400-slot cap.
- **Breadth tier** — minimum-size 0.01 SOL buys on decent fresh curves the main tier passes on (cumulative net inflow ≥ 0.5 SOL), reserving one slot for the main tier, so the 20-coin guardrail holds even in a quiet six hours. It exits at +20%/−15% or after 300 slots.

Reentry is enabled: after an exit, a coin can be bought again when it has dipped at least 3% from its peak or is showing 5-slot momentum of at least 3%, with inflow returning, up to age 600 slots.

Main-tier exits: take profit when the blended multiple reaches +14% or the spot price is +20% above the first fill price; hard stop at −18%; a trailing stop armed at +15% that exits on an 8% fall from peak position equity; exit if the creator sells after entry; 200-slot maximum hold. Buy orders allow 2000 bps slippage; sells allow 5000 bps so a collapsing curve can still be exited instead of being rejected repeatedly.

## Determinism

No clock, no randomness. Every iteration is over insertion-ordered maps or a sort with a mint tie-break, and pending-exit flags self-heal if a sell does not fill, so two runs of the same tape produce byte-identical action logs.

## Layout

- `main.ts` — entry point; runs the strategy with the vendored SDK.
- `strategy.ts` — the bot: per-mint tracking, entry gates, pyramid adds, exits, breadth tier.
- `vendor/agentfun-bot.ts` — the make.fun bot SDK, vendored from the bounty kit.

Run with `node main.ts` under the replay harness.

## License

MIT — see `LICENSE`.
