# Pump.fun Paper Sprint — Launch Scalper (Akun 3)

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/fagamers1234-alt/pumpfun-paper-sprint-akun3/rank.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/fagamers1234-alt/pumpfun-paper-sprint-akun3/reward.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic paper-trading bot for the [Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) on make.fun. It trades 10 SOL of paper money on a 6-hour Pump.fun replay; entries are ranked on Net PnL.

## Strategy

Most pump.fun coins die fast, but the first slots after a launch carry the
most signal. A launch is worth a small bet when it looks organic:

- the creator put in a modest amount of their own SOL (0.3–2.5 SOL in the
  create slot),
- at least 3 distinct non-creator wallets bought in the opening slots,
- the creator has not sold, and the curve already holds 1–100 SOL of real
  SOL.

The bet is 0.3 SOL per coin (still capped at 1% of the curve's real SOL
reserve per reply), decided within 2 slots of the CreateEvent. It takes
profit fast (+5%), cuts losers at -30%, never holds past 200 slots, and
leaves at once when the creator sells while it holds.

Parameters were retuned on this kit's dev window in four sweep stages
(exits → stake/age/buyers → stake/buyers/TP → SL/hold + dev/real windows),
then checked for robustness across four failed-tx draws and at 2x fees
(mean +0.92 SOL, worst draw +0.88 SOL, 2x fees +0.49 SOL).

Everything is a pure function of the batches the harness feeds in: no clock,
no randomness, no I/O. Two runs on the same data produce the same orders.

## Layout

- `main.ts` — entrypoint; the grader runs `node /bot/main.ts`.
- `strategy.ts` — the strategy (entry filter, exits).
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored byte
  for byte.

## Local backtest (dev window)

On the kit's dev window the bot scores about +0.95 SOL net PnL over 331
fills on 143 coins, max drawdown 1.0% — comfortably above the 20-coin
guardrail and the 50% max-drawdown guardrail. The kit's own grader
(`grade-local --driver process`) confirms it: Net PnL +0.9388 SOL,
max drawdown 1.18%, 330 fills, 142 coins, 90% interval [0.287, 1.749] SOL,
+0.5083 SOL at 2x fees (result_sha256
`6704def136d98162c485565fff3dfc0e91dba8fd58141760621bc377c0c59787`).

## License

MIT — see [LICENSE](LICENSE).
