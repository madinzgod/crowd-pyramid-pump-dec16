# CrowdPyramid Pump Dec16

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/madinzgod/crowd-pyramid-pump-dec16/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/madinzgod/crowd-pyramid-pump-dec16/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Paper-trading bot for the [Pump.fun 6H Paper Sprint (Dec 16)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) on make.fun. Paper money only; no real funds traded.

## Strategy

Strict crowd-ignition entries plus aggressive pyramiding:

- **Entry**: young curve (age 60–900 slots) where net inflow over 25 slots is at least max(5 SOL, 65% of real reserves), from at least 8 distinct buyers, price already rising. Proven demand, not a guess.
- **Pyramid**: the harness caps each batch's buys at 1% of real reserves, so size is built by adding repeatedly while flow keeps pouring in and price holds above average cost, up to a concentrated per-coin cap.
- **Exits**: -8% hard stop, flow-death exit, widening trailing stop for runners, stale-position time stop.
- **Guardrail scouts**: tiny 0.012 SOL round trips guarantee the 20-coin minimum in a dead window.

Deterministic and slot-driven: no clock, no randomness, no environment reads, no network.

## Run

The grader runs `node main.ts` (Node 22.18+ strips types natively). The bot speaks the `agent-fun/replay/v2` newline-JSON protocol on stdin/stdout via the vendored SDK shim in `vendor/makefun-bot.ts`.

## License

MIT — see [LICENSE](LICENSE).
