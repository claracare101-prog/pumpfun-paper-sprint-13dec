# Pump.fun paper sprint — selective launch sniper

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/claracare101-prog/pumpfun-paper-sprint-13dec/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/claracare101-prog/pumpfun-paper-sprint-13dec/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Entry for the [make.fun bounty](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
"Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid".

A paper-trading bot for the `pumpfun-replay/v2` harness: 10 SOL of paper
money, pump.fun launches replayed from recorded chain data, ranked on net
PnL after fees over a six-hour window. It only answers `hello`/`batch`
messages on stdin with buy/sell orders on stdout; nothing here touches
real funds.

## How it trades

Most launches are bundled or dumped within slots, so the entry filter is
narrow on purpose. A coin gets bought only inside its first three slots,
only with at least 1 SOL of real reserve already in the curve, exactly two
non-creator buyers (a crowd at birth is usually the bundle), a creator buy
of at most 0.75 SOL, and no creator sell.

Once in, it pyramids up to seven 0.12 SOL adds, at least two slots apart,
only while price holds within 20% of the last buy and recent flow is still
net buying. Exits are quick because these coins dump after the first pump:
take profit +25%, stop −25%, a trailing stop arming at +15% and giving back
8% from the peak, a 100-slot time stop, and an immediate exit if the
creator sells. Position value for every trigger is net of curve fee, exit
fee, and fees already paid — gross marks fired late on the coins bleeding
fees through adds.
The scored window needs round trips on at least 20 coins. If finished
coins fall behind the pace a six-hour window needs (24 per 100k slots),
the buyer filter loosens to 1–3 wallets at a token 0.02 SOL with no adds,
purely to bank round trips, and tightens again once pace recovers. The
1 SOL reserve floor never loosens: orders are capped at 1% of real
reserve, so a thinner curve cannot take the 0.01 SOL buy a round trip
counts.

## Tuning notes, honestly

Parameters were picked on the kit's 24-hour dev tape by checking both
window halves, not just the total. On that tape this configuration nets
about +0.85 SOL over 96 coins with max drawdown around 4.5% and the
guardrails met, versus 0 for holding cash and roughly +0.66 for the
earlier looser parameter set. Wider take-profits, tighter stops, and
fewer adds all tested worse; the creator-buy cap and the trailing stop
were the two changes that raised net while shrinking the losing half.

The dev tape is not the final window, and block-surrogate stress runs
were majority-negative — the edge is real on dev data, thin, and
concentrated in a few coins. Treat the dev number as a sanity check,
not a forecast. The final six hours are recorded after entries
close, on coins nobody has seen yet, which is the whole point.

## Run

The grader runs `node main.ts` (Node 22+, type stripping, no
dependencies). Locally, with the competition kit:
`node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process`.

<sub>Entered on [make.fun](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
