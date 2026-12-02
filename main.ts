// DipRider: full-size dip-buy bot for the cbBTC 24h race.
//
// Entry: arm when the close falls 0.9% below the rolling 120-bar high, then
// buy the moment the close reclaims 0.2% off the trough. The buy spends all
// cash (100% of equity) and fills at the next bar's open. An arm that has
// not reclaimed within 2 hours is dropped as stale instead of bought.
// Exit: no fixed take-profit. A 2% trailing stop from the peak close since
// entry lets the winner run as far as the market carries it, and a 1.5%
// stop-loss from the entry fill caps the downside. After a sell the bot
// sits out 30 bars before it may buy again.
// Long only, one position, no clock, no randomness, no environment — every
// decision is integer math on the bars and fills the harness sends.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const LOOKBACK = 120;
const DIP_NUM = 9910n; // arm at 99.10% of the rolling high (0.9% dip)
const RECLAIM_NUM = 10020n; // buy at 100.20% of the trough (0.2% reclaim)
const TRAIL_NUM = 9800n; // exit at 98.00% of the peak close (2% trailing)
const STOP_NUM = 9850n; // exit at 98.50% of the entry fill (1.5% stop)
const DEN = 10000n;
const COOLDOWN_BARS = 30;
const MAX_SLIPPAGE_BPS = 150;
const MIN_NOTIONAL = 1000000n; // 1 USDC in quote units

const highs: bigint[] = [];
let armed = false;
let armedAt = -1;
let trough: bigint | null = null;
let entry: bigint | null = null;
let peak: bigint | null = null;
let coolUntil = -1;
let pendingId: string | null = null;
let orderNo = 0;

function rollingHigh(): bigint | null {
  let hi: bigint | null = null;
  for (const h of highs) {
    if (hi === null || h > hi) hi = h;
  }
  return hi;
}

function nextId(): string {
  orderNo += 1;
  return `o${orderNo}`;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Record this bar's high for the rolling window. Warm-up bars count
    // too: they exist so the bot can build history before trading opens.
    for (const b of batch.bars) {
      if (b.symbol !== SYMBOL) continue;
      highs.push(BigInt(b.h));
      if (highs.length > LOOKBACK) highs.shift();
    }

    // Reconcile the in-flight order against the fills this batch reports.
    // A fill tells us the entry price of a buy; a rejection leaves the
    // strategy state untouched so the same decision is retried next bar.
    if (pendingId !== null) {
      for (const f of batch.fills) {
        if (f.client_id !== pendingId) continue;
        if (f.status === 'filled') {
          if (f.side === 'buy') {
            entry = BigInt(f.price);
            peak = entry;
            armed = false;
            armedAt = -1;
            trough = null;
          } else {
            entry = null;
            peak = null;
            coolUntil = state.seq + COOLDOWN_BARS;
          }
        }
        pendingId = null;
      }
      if (pendingId !== null) return [];
    }

    const close = state.close(SYMBOL);
    if (state.warmingUp || close === null) return [];

    const pos = state.positions.get(SYMBOL);
    const holding = pos !== undefined && pos.qty > 0n;

    if (holding) {
      // Defensive anchor: a position with no fill seen (never expected).
      if (entry === null) {
        entry = close;
        peak = close;
      }
      if (peak !== null && close > peak) peak = close;
      const stopPrice = (entry * STOP_NUM) / DEN;
      const trailPrice = peak !== null ? (peak * TRAIL_NUM) / DEN : null;
      if (close <= stopPrice || (trailPrice !== null && close <= trailPrice)) {
        const id = nextId();
        pendingId = id;
        return [{ side: 'sell', symbol: SYMBOL, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
      }
      return [];
    }

    // Flat: no open position, so entry/peak are meaningless.
    entry = null;
    peak = null;
    if (state.seq < coolUntil) return [];

    const hi = rollingHigh();
    if (hi === null) return [];

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);

    if (!armed) {
      if (close * DEN <= hi * DIP_NUM) {
        armed = true;
        armedAt = state.seq;
        trough = bar !== undefined ? BigInt(bar.l) : close;
      }
      return [];
    }

    // Armed: a dip that has not reclaimed 0.2% within 2 hours is a slow
    // grind down, not a dip to buy — drop the stale signal and wait for a
    // fresh one instead of catching the falling knife in slow motion.
    if (state.seq - armedAt > LOOKBACK) {
      armed = false;
      armedAt = -1;
      trough = null;
      return [];
    }

    // Armed: track the trough, buy the reclaim, disarm if the dip is gone.
    if (bar !== undefined) {
      const low = BigInt(bar.l);
      if (trough === null || low < trough) trough = low;
    }
    if (trough !== null && close * DEN >= trough * RECLAIM_NUM) {
      if (state.cash < MIN_NOTIONAL) return [];
      const id = nextId();
      pendingId = id;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
    }
    if (close * DEN >= hi * DIP_NUM) {
      armed = false;
      armedAt = -1;
      trough = null;
    }
    return [];
  },
});
