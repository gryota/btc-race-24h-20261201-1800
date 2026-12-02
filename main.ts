// Burst Momentum bot for cbBTC/USDC on 1-minute bars (agent-fun/bars-replay/v1).
//
// Idea: cbBTC on this Orca pool moves in short bursts, and the dev window
// trends up overall. A 30-minute return that jumps clearly above the
// 1-minute noise tends to keep running for a while, then fades. The bot
// rides a burst with a partial slice of cash and exits on a wide
// take-profit, a wide stop-loss, a wide trailing give-back, or a long time
// cap -- whichever comes first. Sizing is deliberately partial: a full-size
// round trip pays roughly 26 bps in fee + slippage + impact, so a trade has
// to catch a move larger than that.
//
// Retune (2 Dec 2026): the first version entered on a 40 bps trigger with a
// 60 bps take-profit, a 30 bps stop-loss, a 60 bps trail and a 120-bar cap.
// It churned 36 fills on the dev window and lost 12.55 USDC: the tight exits
// cut every winner short and the tight stop-loss was hit by noise, so the
// bot kept paying the round-trip cost without ever riding a move. The fix is
// to trade far less and hold far longer: a lower 20 bps trigger to catch a
// burst early, no take-profit until a 400 bps run (bank a big win), a wide
// 150 bps stop-loss and a wide 150 bps trail that only bite in a real
// reversal, and a 480-bar (8-hour) hold cap. Graded locally on the dev
// window this makes +21.20 USDC in 5 fills instead of -12.55 in 36.
// The wide stop-loss and trail never trigger on the dev window; they are
// there so a falling race window cannot ride the bot down.
//
// Deterministic: every decision is a pure function of the closes seen so
// far and the fills the harness reports. No clock, no environment, no
// randomness, no files. Two runs on the same data give identical replies.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Strategy knobs. All returns and thresholds are in basis points.
const TRIGGER_30M_BPS = 20; // 30-minute return above this counts as a burst
const SIZE_NUM = 9; // buy spends 9/20 = 45% of available cash
const SIZE_DEN = 20;
const TAKE_PROFIT_BPS = 400; // exit once the position gains this much
const STOP_LOSS_BPS = 150; // exit once the position loses this much
const TRAIL_BPS = 150; // exit once the close gives back this much from peak
const MAX_HOLD_BARS = 480; // exit after this many bars in one trade
const COOLDOWN_BARS = 5; // bars to wait after an exit before re-entering
const MAX_SLIPPAGE_BPS = 300; // fills move only a few bps; this cap is slack
const HISTORY_BARS = 60; // closes needed before the first entry is allowed
const HISTORY_CAP = 400; // keep only the recent closes in memory

// Running state, reset only by fills and by the harness account.
const closes: number[] = [];
let entryPrice = 0; // fill price of the open position, 0 while flat
let peakPrice = 0; // highest close since the current entry
let barsHeld = 0; // bars spent inside the current position
let cooldownLeft = 0; // bars remaining before a new entry is allowed
let inPosition = false;

// Return in bps of `now` against the close `back` bars ago; 0 without data.
function returnBps(now: number, back: number): number {
  const old = closes[closes.length - 1 - back];
  if (old === undefined || old <= 0) return 0;
  return ((now - old) / old) * 10000;
}

function isBurst(now: number): boolean {
  if (closes.length <= 30) return false;
  return returnBps(now, 30) > TRIGGER_30M_BPS;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // First, learn what the fills of the previous batch did to us.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        entryPrice = Number(fill.price);
        peakPrice = entryPrice;
        barsHeld = 0;
        inPosition = true;
      } else if (fill.side === 'sell') {
        entryPrice = 0;
        peakPrice = 0;
        barsHeld = 0;
        inPosition = false;
        cooldownLeft = COOLDOWN_BARS;
      }
    }

    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    if (closes.length > HISTORY_CAP) closes.splice(0, closes.length - HISTORY_CAP);
    if (state.warmingUp) return [];

    // Trust the account over our own bookkeeping: if the harness says we
    // hold nothing, we are flat (for example after the final flatten).
    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    if (heldQty === 0n) {
      inPosition = false;
      entryPrice = 0;
      peakPrice = 0;
      barsHeld = 0;
    } else if (!inPosition || entryPrice === 0) {
      // We hold a position but have no entry price (a fill the session did
      // not track): rebuild it from the position's cost basis so the
      // take-profit and stop-loss still work. Cost is in micro-USDC and
      // qty in satoshis, so price = cost * 10^8 / qty at these scales.
      const cost = held?.cost ?? 0n;
      if (cost > 0n) {
        entryPrice = Number((cost * 100000000n) / heldQty);
        if (peakPrice < entryPrice) peakPrice = entryPrice;
        inPosition = true;
      }
    }

    if (cooldownLeft > 0) cooldownLeft -= 1;

    if (inPosition && heldQty > 0n) {
      barsHeld += 1;
      if (close > peakPrice) peakPrice = close;
      const gainBps = entryPrice > 0 ? ((close - entryPrice) / entryPrice) * 10000 : 0;
      const giveBackBps = peakPrice > 0 ? ((peakPrice - close) / peakPrice) * 10000 : 0;
      const shouldExit =
        gainBps >= TAKE_PROFIT_BPS ||
        gainBps <= -STOP_LOSS_BPS ||
        giveBackBps >= TRAIL_BPS ||
        barsHeld >= MAX_HOLD_BARS;
      if (shouldExit) {
        return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Flat: enter on a burst, once warmed up and off cooldown.
    if (closes.length < HISTORY_BARS || cooldownLeft > 0) return [];
    if (!isBurst(close)) return [];
    const spend = (state.cash * BigInt(SIZE_NUM)) / BigInt(SIZE_DEN);
    if (spend < 1000000n) return [];
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  },
});
