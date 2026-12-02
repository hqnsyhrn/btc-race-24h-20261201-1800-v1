// DipRider v2 — full-size dip-buy bot with a scale-out exit.
//
// The shape of the paid race bot, pushed harder: buy the whole stack on a
// small dip the moment it bounces, bank half on a big +4% run, and let the
// rest ride a trailing stop with no ceiling. Long only, one position at a
// time, and every decision is integer math on the bars and fills the harness
// sends — no clock, no randomness, no environment, so two runs answer alike.
//
// Entry: arm when the close falls 0.9% under the rolling 120-bar high, then
// buy when the close reclaims 0.2% off the trough. The buy spends all cash.
// Exit: half the position goes at +4% over the entry fill; the runner rides
// a 2% trailing stop from its peak close, and the whole position stops at
// -1.5% under the entry fill. After a full exit the bot sits out 30 bars.
//
// The +4% half target is measured from the entry FILL, not the open: the
// fill pays slippage plus price impact above the open, so the true cost
// basis sits ~30 bps above it. A +5% target never fired on the dev window
// (peak +4.8% over the fill); +4% fires with room to spare.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const LOOKBACK = 120; // bars behind the rolling high
const ARM_NUM = 9910n; // arm when close <= 99.10% of the rolling high (0.9% dip)
const BOUNCE_NUM = 10020n; // buy when close >= 100.20% of the trough (0.2% bounce)
const HALF_NUM = 10400n; // bank half at +4.00% over the entry fill
const TRAIL_NUM = 9800n; // runner exits at 98.00% of its peak close (2% trail)
const STOP_NUM = 9850n; // whole position stops at 98.50% of the entry fill (-1.5%)
const DEN = 10000n;
const COOLDOWN_BARS = 30; // bars to sit out after a full exit
const STALE_BARS = 120; // drop an arm that never bounces within 2 hours
const MAX_SLIP_BPS = 150;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in quote units

class DipRider {
  private highs: bigint[] = [];
  private armed = false;
  private armedSeq = -1;
  private trough: bigint | null = null;
  private entryFill: bigint | null = null;
  private peakClose: bigint | null = null;
  private halfBanked = false;
  private coolUntil = -1;
  private orderNo = 0;
  private pendingBuy: string | null = null;
  private pendingHalf: string | null = null;
  private pendingExit: string | null = null;

  private nextId(): string {
    this.orderNo += 1;
    return `d${this.orderNo}`;
  }

  /** Fold in the fills of the orders decided on the previous batch. */
  private settleFills(state: BarsState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.status === 'rejected') {
        if (fill.client_id === this.pendingBuy) this.pendingBuy = null;
        else if (fill.client_id === this.pendingHalf) this.pendingHalf = null;
        else if (fill.client_id === this.pendingExit) this.pendingExit = null;
        continue;
      }
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy' && fill.client_id === this.pendingBuy) {
        this.pendingBuy = null;
        this.armed = false;
        this.trough = null;
        this.entryFill = BigInt(fill.price);
        this.peakClose = this.entryFill;
        this.halfBanked = false;
      } else if (fill.side === 'sell' && fill.client_id === this.pendingHalf) {
        this.pendingHalf = null;
        this.halfBanked = true;
      } else if (fill.side === 'sell' && fill.client_id === this.pendingExit) {
        this.pendingExit = null;
        this.entryFill = null;
        this.peakClose = null;
        this.halfBanked = false;
        this.coolUntil = state.seq + COOLDOWN_BARS;
      }
    }
  }

  /** Manage an open position: bank half, stop out, or trail the runner. */
  private managePosition(state: BarsState, close: bigint, held: bigint): OrderInput[] {
    if (this.entryFill === null) {
      // Unreachable in practice: a position only comes from our own buy
      // fill, which sets the entry. Fall back to the current close so the
      // stops still have something to work from.
      this.entryFill = close;
      this.peakClose = close;
    }
    if (this.peakClose === null || close > this.peakClose) this.peakClose = close;
    if (this.pendingHalf !== null || this.pendingExit !== null) return [];
    const entry = this.entryFill;
    const peak = this.peakClose;
    // Bank half on a big run.
    if (!this.halfBanked && close * DEN >= entry * HALF_NUM) {
      const half = held / 2n;
      if (state.value(SYMBOL, held - half, close) < MIN_NOTIONAL) {
        // Selling half would strand a dust runner: bank it all instead.
        const id = this.nextId();
        this.pendingExit = id;
        return [{ side: 'sell', symbol: SYMBOL, qty: held, max_slippage_bps: MAX_SLIP_BPS, client_id: id }];
      }
      if (state.value(SYMBOL, half, close) >= MIN_NOTIONAL) {
        const id = this.nextId();
        this.pendingHalf = id;
        return [{ side: 'sell', symbol: SYMBOL, qty: half, max_slippage_bps: MAX_SLIP_BPS, client_id: id }];
      }
      // The half would be dust: fall through to the full-exit checks.
    }
    // Stop-loss, then the runner's trailing stop: both sell everything left.
    if (close * DEN <= entry * STOP_NUM || close * DEN <= peak * TRAIL_NUM) {
      const id = this.nextId();
      this.pendingExit = id;
      return [{ side: 'sell', symbol: SYMBOL, qty: held, max_slippage_bps: MAX_SLIP_BPS, client_id: id }];
    }
    return [];
  }

  /** Look for the next dip while flat. */
  private lookForDip(state: BarsState, bar: { l: string }, close: bigint): OrderInput[] {
    if (this.pendingBuy !== null) return [];
    if (state.seq < this.coolUntil) return [];
    let high: bigint | null = null;
    for (const h of this.highs) if (high === null || h > high) high = h;
    if (high === null) return [];
    const low = BigInt(bar.l);
    if (!this.armed) {
      if (close * DEN <= high * ARM_NUM) {
        this.armed = true;
        this.armedSeq = state.seq;
        this.trough = low;
      }
      return [];
    }
    if (this.trough === null || low < this.trough) this.trough = low;
    const trough = this.trough;
    if (state.seq - this.armedSeq > STALE_BARS) {
      this.armed = false;
      this.trough = null;
      return [];
    }
    if (close * DEN >= trough * BOUNCE_NUM) {
      const cash = state.cash;
      if (cash < MIN_NOTIONAL) return [];
      const id = this.nextId();
      this.pendingBuy = id;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIP_BPS, client_id: id }];
    }
    if (close * DEN > high * ARM_NUM) {
      // The dip has evaporated without a bounce: drop the arm.
      this.armed = false;
      this.trough = null;
    }
    return [];
  }

  decide(state: BarsState, batch: Batch): OrderInput[] {
    this.settleFills(state, batch);
    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    const close = state.close(SYMBOL);
    if (bar === undefined || close === null) return [];
    this.highs.push(BigInt(bar.h));
    if (this.highs.length > LOOKBACK) this.highs.shift();
    const held = state.positions.get(SYMBOL)?.qty ?? 0n;
    if (held > 0n) return this.managePosition(state, close, held);
    return this.lookForDip(state, bar, close);
  }
}

const rider = new DipRider();

await runBars({
  onBatch(state, batch) {
    return rider.decide(state, batch);
  },
});
