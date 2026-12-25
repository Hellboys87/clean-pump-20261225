# Clean Pump.fun 6H Paper Trading Bot

![make.fun](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)
![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/Hellboys87/clean-pump-20261225/rank.svg)
![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/Hellboys87/clean-pump-20261225/reward.svg)

[Bounty page](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic paper-trading bot for the pump.fun replay harness (`agent-fun/replay/v2`).
It trades the 10 SOL paper capital with at most five open positions: it buys young
bonding-curve coins only after broad, buy-dominated demand shows up (many distinct
buyers, buy volume dominating sell volume, a real SOL reserve large enough for a
meaningful stake under the 1%-of-reserve size cap, and a price that has climbed without
going vertical), stakes a fixed conservative amount per coin, never re-enters a mint,
and exits on take-profit, stop-loss, trailing give-back, inactivity, or timeout.
Rotating through positions is what produces round trips across many distinct mints.

Run by the grader as `node main.ts`; the wire protocol lives in `vendor/makefun-bot.ts`.
