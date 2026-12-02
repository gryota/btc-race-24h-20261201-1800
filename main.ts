// Momentum rider for cbBTC/USDC, 1-minute bars (agent-fun/bars-replay/v1).
//
// What it does: cbBTC on this Orca pool drifts up in bursts. When the
// 30-minute return jumps clearly above the minute-to-minute noise, the bot
// buys a slice of its cash and rides the move. It only gets out on a big
// take-profit, a wide stop-loss, a wide give-back from the peak, or after
// eight hours in one trade -- whichever comes first. The point of the wide
// exits is to stay in the trend instead of churning: a full round trip
// costs about 26 bps in fees, slippage and impact, so a trade must catch a
// move bigger than that, and tight exits just hand the round-trip cost to
// the pool over and over.
//
// History (2 Dec 2026): the first cut entered on a 40 bps trigger with a
// 60 bps target, a 30 bps stop and a 120-bar cap. It fired 36 times on the
// dev window and finished 12.55 USDC down -- every winner was cut short
// and the tight stop was tripped by noise. This cut lowers the trigger to
// 20 bps so it catches a burst early, widens the target to 400 bps, the
// stop to 150 bps and the trail to 150 bps, and stretches the hold to 480
// bars. Graded locally on the dev window it makes +21.20 USDC in 5 fills
// with a 0.6% maximum drawdown. The wide stop and trail never fire on the
// dev window; they exist so a falling race window cannot ride the bot down.
//
// Deterministic: each reply is a pure function of the closes seen so far
// and the fills the harness reports. No clock, no environment, no
// randomness, no files. The same data always gives the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// All tunables in one place. Returns and thresholds are basis points.
const CFG = {
  triggerBps: 20, // 30-minute return above this counts as a burst
  sizeNum: 9, // buy spends 9/20 = 45% of available cash
  sizeDen: 20,
  takeProfitBps: 400, // leave once the position gains this much
  stopLossBps: 150, // leave once the position loses this much
  trailBps: 150, // leave once the close gives back this much from the peak
  maxHold: 480, // leave after this many bars in one trade
  cooldown: 5, // bars to wait after an exit before entering again
  maxSlippageBps: 300, // fills move only a few bps; this cap is slack
  historyBars: 60, // closes needed before the first entry is allowed
  historyCap: 400, // keep only the recent closes in memory
};

// Position bookkeeping, reset only by fills and by the harness account.
const hist: number[] = [];
let entryPx = 0; // fill price of the open position, 0 while flat
let peakPx = 0; // highest close since the current entry
let heldBars = 0; // bars spent inside the current position
let coolLeft = 0; // bars remaining before a new entry is allowed
let open = false; // whether a position is open

// Return in bps of `now` against the close `back` bars ago; 0 without data.
function retBps(now: number, back: number): number {
  const old = hist[hist.length - 1 - back];
  if (old === undefined || old <= 0) return 0;
  return ((now - old) / old) * 10000;
}

// True when the last 30 minutes ran up past the trigger. Thirty minutes
// is the burst timescale: shorter windows are mostly noise, longer ones
// react too late to catch the move.
function burstNow(now: number): boolean {
  if (hist.length <= 30) return false;
  return retBps(now, 30) > CFG.triggerBps;
}

// True when any exit rule fires for a position up `gainBps` from entry
// that has given back `giveBps` from its peak after `held` bars.
function exitNow(gainBps: number, giveBps: number, held: number): boolean {
  return (
    gainBps >= CFG.takeProfitBps ||
    gainBps <= -CFG.stopLossBps ||
    giveBps >= CFG.trailBps ||
    held >= CFG.maxHold
  );
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // First, learn what the fills of the previous batch did to us.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        entryPx = Number(fill.price);
        peakPx = entryPx;
        heldBars = 0;
        open = true;
      } else if (fill.side === 'sell') {
        entryPx = 0;
        peakPx = 0;
        heldBars = 0;
        open = false;
        coolLeft = CFG.cooldown;
      }
    }

    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    hist.push(close);
    if (hist.length > CFG.historyCap) hist.splice(0, hist.length - CFG.historyCap);
    if (state.warmingUp) return [];

    // Trust the account over our own bookkeeping: if the harness says we
    // hold nothing, we are flat (for example after the final flatten).
    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    if (heldQty === 0n) {
      open = false;
      entryPx = 0;
      peakPx = 0;
      heldBars = 0;
    } else if (!open || entryPx === 0) {
      // We hold a position but have no entry price (a fill the session did
      // not track): rebuild it from the position's cost basis so the exits
      // still work. Cost is in micro-USDC and qty in satoshis, so price =
      // cost * 10^8 / qty at these scales.
      const cost = held?.cost ?? 0n;
      if (cost > 0n) {
        entryPx = Number((cost * 100000000n) / heldQty);
        if (peakPx < entryPx) peakPx = entryPx;
        open = true;
      }
    }

    if (coolLeft > 0) coolLeft -= 1;

    if (open && heldQty > 0n) {
      heldBars += 1;
      if (close > peakPx) peakPx = close;
      const gainBps = entryPx > 0 ? ((close - entryPx) / entryPx) * 10000 : 0;
      const giveBps = peakPx > 0 ? ((peakPx - close) / peakPx) * 10000 : 0;
      if (exitNow(gainBps, giveBps, heldBars)) {
        return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: CFG.maxSlippageBps }];
      }
      return [];
    }

    // Flat: enter on a burst, once warmed up and off cooldown.
    if (hist.length < CFG.historyBars || coolLeft > 0) return [];
    if (!burstNow(close)) return [];
    const spend = (state.cash * BigInt(CFG.sizeNum)) / BigInt(CFG.sizeDen);
    if (spend < 1000000n) return [];
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: CFG.maxSlippageBps }];
  },
});
