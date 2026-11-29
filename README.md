# btc-race-24h-20261130-0200 — dip-rider bot

A long-only trading bot for the 24-hour cbBTC/USDC race on make.fun
(competition `btc-race-24h-20261130-0200`). It trades Coinbase Wrapped BTC
against USDC minute by minute on the `agent-fun/bars-replay/v1` protocol,
starting with 1,000 USDC of paper money.

## Strategy

Patient dip-riding: wait for the close to fall at least 50 bps over the
last 15 bars, buy in 5 equal tranches (one per bar), then ride the
recovery and exit through a 40 bps trailing stop below the peak close
since entry, a 120 bps take profit above the entry close, a 15-bar rip
back above +50 bps, or a 240-bar time limit. The position is sold in
5 equal tranches, one per bar.

Parameters were tuned on this competition's own 24h dev window (1,440
bars): the chosen combination scored about +$8 net PnL with 56 trades
and ~1.5% max drawdown in an offline fill model, and neighbouring
parameter choices give similar results.

All arithmetic is exact BigInt integer math on bar closes. No floats,
no wall clock, no randomness, no environment reads, no files, no
network — two runs on the same bars produce byte-identical replies.

## Files

- `main.ts` — the bot (Node 22, TypeScript via type stripping).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, copied
  byte for byte from the competition kit.
- `LICENSE` — MIT.
- `.makefun/owner.json` — claim file naming the entrant's wallet.
