// Dip-rider for the 24h cbBTC/USDC race (btc-race-24h-20261130-0200).
//
// Why this shape: on 1-minute bars cbBTC drifts only a few bps per bar,
// while a full-size round trip costs roughly 26 bps (4 bps fee + 2 bps
// slippage each way, plus constant-product impact against the pool's open
// depth). Chasing every wiggle therefore loses money. The patient play is
// to wait for a genuine short dip, buy it in slices, and let the bounce
// carry the position out through a trailing stop.
//
//   Entry: the close has fallen at least 50 bps over the last 15 bars.
//   Scale in: 3 equal buy tranches, one per bar, each a third of the cash
//     held when the signal fired. A dip that triggered the signal often
//     deepens for a few more bars, so later tranches usually buy cheaper,
//     and three tranches get the position built faster than five, so more
//     of it catches the bounce.
//   Hold: track the highest close since entry. Exit when the close drops
//     40 bps below that peak (trailing stop), or rises 120 bps above the
//     entry close (take profit), or the 15-bar return rips back above
//     +50 bps, or 240 bars have passed since the signal.
//   Scale out: 3 equal sell tranches, one per bar, so a rally that keeps
//     running is sold into rather than out of, and the exit completes
//     faster than with five.
//
// Tuned on this competition's own 24h dev window (1,440 bars): the
// 15-bar / 50 bps / 40 bps-trail / 120 bps-profit combination with 3
// tranches each way was the best of a small grid searched offline, at
// about +$14.39 net PnL, 33 trades and ~1.3% max drawdown in the kit's
// grader. Neighbouring parameter choices give similar results, so the bot
// is not balanced on a knife edge: the edge comes from the dip-and-trail
// shape, not one magic number. (Five tranches each way scored a touch
// lower, about +$14.28 with ~1.5% drawdown; tighter trailing stops,
// a lower entry threshold and shorter lookbacks all scored clearly worse.)
//
// Determinism: every comparison is exact BigInt integer arithmetic on the
// bar closes the harness sends. No floats, no wall clock, no randomness,
// no environment reads, no files, no network. Two runs on the same bars
// therefore send byte-identical replies, as the grader requires.

import {
  runBars,
  type BarsState,
  type Batch,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// How far back the dip is measured, in bars.
const LOOKBACK = 15;
// Enter when the LOOKBACK-bar return is worse than -ENTRY_BPS bps.
const ENTRY_BPS = 50n;
// Exit on a rally of more than ENTRY_BPS bps over the same lookback.
const RIP_BPS = 50n;
// Trailing stop: exit when the close is TRAIL_BPS bps under the peak
// close seen since entry.
const TRAIL_BPS = 40n;
// Take profit: exit when the close is PROFIT_BPS bps over the entry close.
const PROFIT_BPS = 120n;
// Give up on a position after this many bars.
const MAX_HOLD = 240;
// Tranches used to build the position up and wind it down. Three, not
// five: the position is built and exited faster, so more of it catches
// the bounce and less of it lingers in a fading rally.
const BUY_TRANCHES = 3;
const SELL_TRANCHES = 3;
// Slippage cap on every order, in bps (2% past the latest close).
const SLIPPAGE_CAP_BPS = 200;

const BPS_DENOM = 10_000n;

type Phase = 'IDLE' | 'ACCUMULATE' | 'RIDE' | 'UNWIND';

// Last LOOKBACK + 1 closes, oldest first; the last element is the latest.
const recentCloses: bigint[] = [];
let phase: Phase = 'IDLE';
// Close of the bar the entry signal fired on.
let signalClose = 0n;
// Batch seq of the bar the entry signal fired on.
let signalSeq = -1;
// Highest close since the position started building.
let highWater = 0n;
// Tranches still to buy / sell in the current round trip.
let buysRemaining = 0;
let sellsRemaining = 0;
// Cash held when the entry signal fired; each buy tranche is a share of it.
let signalCash = 0n;

/** True when the move from `from` to `to` is a fall of more than `bps`. */
function fellByMoreThan(to: bigint, from: bigint, bps: bigint): boolean {
  return (to - from) * BPS_DENOM < -bps * from;
}

/** True when the move from `from` to `to` is a rise of more than `bps`. */
function roseByMoreThan(to: bigint, from: bigint, bps: bigint): boolean {
  return (to - from) * BPS_DENOM > bps * from;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    if (state.warmingUp) return [];
    const close = BigInt(bar.c);
    recentCloses.push(close);
    if (recentCloses.length > LOOKBACK + 1) recentCloses.shift();

    const minTicket = BigInt(state.hello.fees.min_notional_quote_units);
    const held = state.positions.get(SYMBOL);

    // --- IDLE: wait for a dip of ENTRY_BPS bps over the lookback ---------
    if (phase === 'IDLE') {
      const dipped =
        recentCloses.length === LOOKBACK + 1 &&
        fellByMoreThan(close, recentCloses[0]!, ENTRY_BPS);
      if (!dipped) return [];
      phase = 'ACCUMULATE';
      signalClose = close;
      signalSeq = state.seq;
      highWater = close;
      signalCash = state.cash;
      buysRemaining = BUY_TRANCHES;
    }

    // --- ACCUMULATE: one buy tranche per bar ----------------------------
    if (phase === 'ACCUMULATE') {
      if (buysRemaining > 0) {
        let spend = signalCash / BigInt(BUY_TRANCHES);
        if (spend < minTicket) spend = minTicket;
        if (spend > state.cash) spend = state.cash;
        if (spend < minTicket) {
          // Not enough cash left for even the minimum ticket: abandon.
          phase = 'IDLE';
          buysRemaining = 0;
          return [];
        }
        buysRemaining -= 1;
        if (buysRemaining === 0) {
          phase = 'RIDE';
          highWater = close;
        }
        return [
          {
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: spend,
            max_slippage_bps: SLIPPAGE_CAP_BPS,
          },
        ];
      }
      phase = 'RIDE';
      highWater = close;
    }

    // --- RIDE: hold through the recovery, exit on trail / profit / rip ---
    if (phase === 'RIDE') {
      if (held === undefined || held.qty === 0n) {
        // Nothing held (every buy was refused): back to waiting.
        phase = 'IDLE';
        return [];
      }
      if (close > highWater) highWater = close;
      const rippedBack =
        recentCloses.length === LOOKBACK + 1 &&
        roseByMoreThan(close, recentCloses[0]!, RIP_BPS);
      const stoppedOut = (highWater - close) * BPS_DENOM >= TRAIL_BPS * highWater;
      const tookProfit =
        (close - signalClose) * BPS_DENOM >= PROFIT_BPS * signalClose;
      const stale = state.seq - signalSeq >= MAX_HOLD;
      if (stoppedOut || tookProfit || rippedBack || stale) {
        phase = 'UNWIND';
        sellsRemaining = SELL_TRANCHES;
      } else {
        return [];
      }
    }

    // --- UNWIND: one sell tranche per bar --------------------------------
    if (phase === 'UNWIND') {
      if (held !== undefined && held.qty > 0n && sellsRemaining > 0) {
        const qty = held.qty / BigInt(sellsRemaining);
        sellsRemaining -= 1;
        if (sellsRemaining === 0 || held.qty - qty <= 0n) {
          phase = 'IDLE';
        }
        if (qty > 0n) {
          return [
            {
              side: 'sell',
              symbol: SYMBOL,
              qty,
              max_slippage_bps: SLIPPAGE_CAP_BPS,
            },
          ];
        }
        return [];
      }
      phase = 'IDLE';
      return [];
    }

    return [];
  },
});
