// stocks-race-24h-20261202-0400 — "Core + contrarian tilt + dip top-up" bot.
//
// Strategy (written from scratch for this competition; not a kit baseline):
//  1. CORE: on the first tradable batch, buy $225 of each of the four xStocks
//     ($900 invested, $100 cash reserve). The core rides the market drift and
//     is flattened by the harness at the end of the window.
//  2. CONTRARIAN TILT: every 60 bars, recompute each asset's 240-bar return
//     z-score (return divided by realised volatility). Target weights tilt
//     AWAY from the recent winners and TOWARD the recent laggards by up to
//     3 percentage points (25% +/- 3pp), because on this market 30-minute
//     moves partly mean-revert (a >0.5% 30-min drop in NVDAX was followed by
//     +15.6 bps on average over the next 30 min on the dev window). Rebalance
//     only when a weight is more than 0.8pp off target, so trades stay small.
//  3. DIP TOP-UP: when an asset's 30-min return falls more than 2 sigma below
//     zero (sigma from trailing 240-min realised volatility), spend up to $40
//     of the cash reserve on it (max 8 open dip lots per asset, 15-bar
//     cooldown). A dip lot is sold when it recovers +0.6% over its fill price
//     or after 180 bars if it is back above its fill price; otherwise it
//     simply joins the core and is flattened at the end.
//
// Costs discipline: every round trip pays ~30 bps in fee + slippage (plus
// impact), so the bot trades small and only on multi-sigma signals; the core
// does the heavy lifting and the overlay only nudges. Orders placed in one
// reply are netted against each other (buys vs the weight cap, sells vs the
// position held) because the harness state is a batch-start snapshot. No wall
// clock, no network, no randomness: every decision is a pure function of the
// bars seen so far, so two runs on the same data produce identical orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMBOLS)[number];

// --- tunables (chosen on the dev window, neighbours checked, not knife-edge) ---
const CORE_NOTIONAL = 225_000_000n; // $225 per asset at the start (quote units)
const TILT_PP = 0.03; // max tilt in weight points away from 25%
const TILT_EVERY = 60; // bars between target recomputes
const TILT_LOOK = 240; // bars of history for the z-score
const REBAL_BAND = 0.008; // rebalance when |weight - target| exceeds this
const DIP_Z = -2.0; // 30-min return z-score that triggers a dip buy
const DIP_SIZE = 40_000_000n; // $40 max per dip buy
const DIP_MAX_LOTS = 8;
const DIP_COOLDOWN = 15; // bars between dip buys of the same asset
const DIP_RECOVERY = 0.006; // sell a dip lot at +0.6% over its fill price
const DIP_MAX_HOLD = 180; // bars, then sell if back above fill price
const MIN_CASH_AFTER_DIP = 50_000_000n; // keep at least $50 cash reserve
const STOP_LAST = 10; // no new trades in the final 10 bars
const MAX_SLIPPAGE_BPS = 300;

interface DipLot {
  qty: bigint;
  entry: number; // fill price (raw units), scale-free vs closes when ratioed
  bar: number;
}

const closes = new Map<Sym, number[]>(); // raw close per bar (ratios only)
const targets = new Map<Sym, number>();
for (const s of SYMBOLS) {
  closes.set(s, []);
  targets.set(s, 0.25);
}
const dipLots = new Map<Sym, DipLot[]>();
const lastDipBar = new Map<Sym, number>();
for (const s of SYMBOLS) {
  dipLots.set(s, []);
  lastDipBar.set(s, -9999);
}
let coreBought = false;
let dipCounter = 0;

function logReturns(hist: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < hist.length; i++) out.push(Math.log(hist[i] / hist[i - 1]));
  return out;
}

function realisedSigma(hist: number[], n: number): number {
  const rets = logReturns(hist.slice(-n));
  if (rets.length < 2) return 0;
  let ss = 0;
  for (const r of rets) ss += r * r;
  return Math.sqrt(ss / rets.length);
}

function zScore(hist: number[], look: number): number {
  if (hist.length <= look) return 0;
  const sig = realisedSigma(hist, look) * Math.sqrt(look);
  if (sig <= 0) return 0;
  return (hist[hist.length - 1] / hist[hist.length - 1 - look] - 1) / sig;
}

// Quantity (raw units) of `symbol` worth `valueQuoteUnits` at its latest close.
function qtyForValue(state: BarsState, symbol: Sym, valueQuoteUnits: bigint): bigint {
  const sym = state.symbols.get(symbol);
  const bar = state.latest.get(symbol);
  if (sym === undefined || bar === undefined) return 0n;
  const price = BigInt(bar.c);
  if (price <= 0n) return 0n;
  const scale = BigInt(sym.qty_scale + sym.price_scale - state.hello.capital.quote_scale);
  return (valueQuoteUnits * 10n ** scale) / price;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    if (state.warmingUp) return orders;

    // Fold fills first: confirm dip lots and shrink them on sells (FIFO).
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const sym = f.symbol as Sym;
      if (!SYMBOLS.includes(sym)) continue;
      if (f.client_id.startsWith('dip') && f.side === 'buy') {
        dipLots.get(sym)!.push({ qty: BigInt(f.qty), entry: Number(f.price), bar: batch.seq });
      } else if (f.side === 'sell') {
        let left = BigInt(f.qty);
        const lots = dipLots.get(sym)!;
        while (left > 0n && lots.length > 0) {
          const lot = lots[0]!;
          if (lot.qty <= left) {
            left -= lot.qty;
            lots.shift();
          } else {
            lot.qty -= left;
            left = 0n;
          }
        }
      }
    }

    // Record this batch's closes.
    for (const b of batch.bars) {
      const sym = b.symbol as Sym;
      if (SYMBOLS.includes(sym)) closes.get(sym)!.push(Number(b.c));
    }

    const nearEnd = state.seq >= 1440 - STOP_LAST;

    // 1. CORE: buy $225 of each asset on the first tradable batch.
    if (!coreBought && !nearEnd) {
      for (const s of SYMBOLS) {
        const room = state.weightRoom(s);
        const amt = CORE_NOTIONAL < room ? CORE_NOTIONAL : room;
        if (amt >= 1_000_000n) {
          orders.push({ side: 'buy', symbol: s, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      coreBought = true;
      return orders; // nothing else to do on the first batch
    }
    if (!coreBought || nearEnd) return orders;

    // Cash available for buys this reply (sells in this reply never fund buys).
    let cashLeft = state.cash;
    // Orders placed earlier in this same reply are NOT yet reflected in
    // `state` (positions / weightRoom are batch-start snapshots), so track
    // them here: without this, a tilt buy plus a dip buy, or a tilt sell
    // plus dip recovery sells, for the same asset in one batch could
    // together exceed the weight cap / the position held and get rejected.
    const boughtThisReply = new Map<Sym, bigint>();
    const soldThisReply = new Map<Sym, bigint>();
    for (const s of SYMBOLS) {
      boughtThisReply.set(s, 0n);
      soldThisReply.set(s, 0n);
    }
    const pushBuy = (symbol: Sym, amt: bigint): void => {
      if (amt < 1_000_000n) return;
      if (amt > cashLeft) amt = cashLeft;
      if (amt < 1_000_000n) return;
      const room = state.weightRoom(symbol) - boughtThisReply.get(symbol)!;
      if (amt > room) amt = room;
      if (amt < 1_000_000n) return;
      orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= amt;
      boughtThisReply.set(symbol, boughtThisReply.get(symbol)! + amt);
    };
    // Returns the quantity actually ordered (0n when nothing was placed).
    const pushSell = (symbol: Sym, qty: bigint): bigint => {
      const held = (state.positions.get(symbol)?.qty ?? 0n) - soldThisReply.get(symbol)!;
      if (qty > held) qty = held;
      if (qty <= 0n) return 0n;
      const val = state.value(symbol, qty);
      if (val < 1_000_000n && qty < held) return 0n; // below min notional unless emptying
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      soldThisReply.set(symbol, soldThisReply.get(symbol)! + qty);
      return qty;
    };

    // 2. CONTRARIAN TILT: refresh targets every 60 bars from 240-bar z-scores.
    if (state.seq % TILT_EVERY === 0) {
      const raw = new Map<Sym, number>();
      let total = 0;
      for (const s of SYMBOLS) {
        const hist = closes.get(s)!;
        const z = zScore(hist, TILT_LOOK);
        const t = 0.25 - TILT_PP * Math.max(-1, Math.min(1, z / 2));
        raw.set(s, t);
        total += t;
      }
      for (const s of SYMBOLS) targets.set(s, raw.get(s)! / total);
    }

    // Rebalance toward targets when outside the band.
    for (const s of SYMBOLS) {
      const close = state.close(s);
      if (close === null) continue;
      const held = state.positions.get(s)?.qty ?? 0n;
      const weight = Number(state.value(s, held)) / Number(state.equity);
      const diff = targets.get(s)! - weight;
      if (Math.abs(diff) <= REBAL_BAND) continue;
      if (diff > 0) {
        pushBuy(s, BigInt(Math.floor(diff * Number(state.equity))));
      } else {
        pushSell(s, qtyForValue(state, s, BigInt(Math.floor(-diff * Number(state.equity)))));
      }
    }

    // 3. DIP TOP-UPS: buy sharp 30-min drops, sell on recovery.
    for (const s of SYMBOLS) {
      const hist = closes.get(s)!;
      const close = state.close(s);
      if (close === null || hist.length <= TILT_LOOK) continue;

      // Recovery sells of open dip lots.
      const lots = dipLots.get(s)!;
      const closeNum = Number(close);
      for (const lot of [...lots]) {
        if (closeNum >= lot.entry * (1 + DIP_RECOVERY) || (state.seq - lot.bar > DIP_MAX_HOLD && closeNum > lot.entry)) {
          // Only drop the lot from tracking when a sell was actually placed;
          // otherwise it stays open and retries next batch.
          if (pushSell(s, lot.qty) > 0n) {
            const idx = lots.indexOf(lot);
            if (idx >= 0) lots.splice(idx, 1);
          }
        }
      }

      // New dip buy.
      const sig = realisedSigma(hist, TILT_LOOK);
      if (sig <= 0) continue;
      const z30 = (hist[hist.length - 1] / hist[hist.length - 31] - 1) / (sig * Math.sqrt(30));
      if (
        z30 < DIP_Z &&
        lots.length < DIP_MAX_LOTS &&
        state.seq - lastDipBar.get(s)! > DIP_COOLDOWN &&
        cashLeft - MIN_CASH_AFTER_DIP >= 1_000_000n
      ) {
        const affordable = cashLeft - MIN_CASH_AFTER_DIP;
        const room = state.weightRoom(s) - boughtThisReply.get(s)!;
        let amt = DIP_SIZE < affordable ? DIP_SIZE : affordable;
        if (amt > room) amt = room;
        if (amt < 1_000_000n) continue; // no room under the weight cap: skip, no cooldown set
        dipCounter += 1;
        orders.push({
          side: 'buy',
          symbol: s,
          notional_quote_units: amt,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `dip${dipCounter}`,
        });
        cashLeft -= amt;
        boughtThisReply.set(s, boughtThisReply.get(s)! + amt);
        lastDipBar.set(s, state.seq);
      }
    }

    return orders;
  },
});
