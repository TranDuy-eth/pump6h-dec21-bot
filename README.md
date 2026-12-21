# Graduation-Hazard Velocity & Buyer-Entropy Ladder Bot

[![bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/TranDuy-eth/pump6h-dec21-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/TranDuy-eth/pump6h-dec21-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

Deterministic Pump.fun bonding-curve paper-trading bot built for the [Pump.fun 6H Paper Sprint (Dec 21)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a) on [make.fun](https://make.fun).

## Strategy Overview

1. **Multi-Scale Graduation-Hazard & Buyer-Entropy Selection**
   - Tracks active bonding curves across rolling `15`-slot, `60`-slot, and `120`-slot event windows.
   - Ranks candidate launches by **graduation hazard velocity** `(delta_rq / delta_slot) / max(8, 85 - r_q)` weighted by the **Shannon entropy of distinct buyer wallet volumes** and net-inflow ratio.
   - Filters wash-traded and concentrated curves via minimum unique-seller proof (`>= 2` lifetime sellers), single-wallet buy-volume concentration cap (`<= 24%`), and a `1200`-slot creator-sell cooldown veto.

2. **Wave-Spaced Reserve-Capped Buy Laddering**
   - Scales into confirmed organic stampedes using `96 bps` of `real_quote_reserves` per tranche across consecutive positive-inflow slots inside `r_q in [11, 68] SOL`, strictly honoring `max_open_positions (5)`, `max_order_bps_of_real_reserve (100)`, and `freeCashLamports()`.

3. **On-Chain Holder-Drain Ledger, Partial Cost-Lock & Adaptive 2-Regime Exit**
   - Maintains exact per-wallet net token balances from on-chain `TradeEvent` flows (`walletTokens`) to compute the curve-drain impact (`top1DrainFrac`) if the largest non-creator holder exited into `v_b / v_q`.
   - Applies early pre-rug profit harvesting and tighter reserve ceilings on whale-seeded curves (`top1DrainFrac > 0.72`), while banking a `25%` partial cost-lock rung at `+90%` on mid-reserve (`< 58 SOL`) distributed crowd curves and letting `>= 58 SOL` graduation sprints ride toward `CompleteEvent` (`85 SOL`).
   - Triggers immediate `9000 bps` emergency exits on creator sells (`TradeEvent.user === creator && !is_buy`) or large whale dumps during negative short-window net inflow, paired with a constant-product invariant `peakVq^2` 2-regime trailing stop.

4. **Clean-Flow Pace-Adaptive Scouts**
   - Executes lightweight (`0.0115 SOL`) clean-flow round-trip scouts while reserving open position capacity for high-conviction alpha ladders, ensuring consistent coin breadth and low drawdown across quiet and high-activity market regimes.

## Repository Layout

- `main.ts` — Node 22 entrypoint invoking `runBot(createStrategy())`
- `strategy.ts` — Deterministic trading strategy implementation (`createStrategy()`)
- `vendor/makefun-bot.ts` — Official Make.fun Pump.fun replay SDK
- `.makefun/owner.json` — Make.fun wallet ownership claim
- `LICENSE` — MIT License
