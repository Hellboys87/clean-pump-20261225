// Clean Pump.fun 6H paper trading bot.
//
// Strategy in one paragraph: on every batch we update a small per-mint ledger from the
// trade events of that slot, then decide orders. A mint becomes buyable only after it has
// shown real, broad demand on the bonding curve: enough trades, many distinct buyers,
// buy volume clearly dominating sell volume, a real SOL reserve big enough that the
// harness size cap (1% of real reserve) allows a meaningful stake, and a price that has
// already climbed from its first trade without going fully vertical. We stake a fixed,
// conservative slice of the 10 SOL paper capital, hold at most five positions (the hello
// caps), never re-enter a mint we already traded, and exit on take-profit, stop-loss, a
// trailing give-back from the peak, inactivity, or a hard timeout. Rotating out of every
// position is what lets five slots produce round trips on far more than twenty mints,
// which the guardrails require. If entries fall behind the pace needed for that, the
// entry filters loosen in steps instead of the bot sitting in cash.
//
// Determinism: no clock, no environment, no Math.random; every decision follows from the
// hello message and the batches received so far.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- sizing and risk knobs -------------------------------------------------
const STAKE_SOL = 0.3; // per position; five open = 1.5 SOL of the 10 SOL paper capital
const MIN_STAKE_SOL = 0.02; // never bother below this (guardrail round trip is 0.01 SOL)
const TAKE_PROFIT = 1.18; // sell when price reaches 1.18x the entry fill price
const STOP_LOSS = 0.9; // sell when price falls to 0.9x entry
const TRAIL_ARM = 1.15; // trailing exit arms once price has touched 1.15x entry
const TRAIL_GIVEBACK = 0.93; // ...and fires when price drops to 93% of the peak, keeping more
                             // of a run that stalls below the take-profit line
const MAX_HOLD_SLOTS = 650; // ~4.3 minutes at ~0.4s per slot; give a working position more
                            // time to reach take-profit before the timeout forces an exit
const STALE_SLOTS = 300; // no trade on a held mint for this long: leave
const MAX_ENTRIES = 60; // hard cap on buys over the whole run; the quality filters and the
                        // five-position cap are the real limiters, this only stops a runaway
                        // churn loop from burning fees if candidates never dry up
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 3000;

// ---- entry filter knobs ----------------------------------------------------
const MIN_REAL_RESERVE_SOL = 10; // below this the 1% size cap is under 0.1 SOL
const MAX_REAL_RESERVE_SOL = 45; // late-curve coins have little upside left
const MIN_AGE_SLOTS = 15;
const MAX_AGE_SLOTS = 6000; // only young coins, roughly the first 40 minutes
const MIN_PRICE_RUN = 1.5; // price must be up at least 50% from its first trade
const MAX_PRICE_RUN = 3.5; // but not already up 3.5x (chasing a vertical candle)
const MAX_SINGLE_BUY_SHARE = 0.45; // one wallet must not be most of the buy volume

interface MintLedger {
  createdSlot: number;
  firstPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  trades: number;
  buySol: number;
  sellSol: number;
  biggestBuySol: number;
  buyers: Set<string>;
  priceTrail: { slot: number; price: number }[];
}

interface OpenTrade {
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
}

const ledgers = new Map<string, MintLedger>();
const openTrades = new Map<string, OpenTrade>();
const tradedMints = new Set<string>();
let firstSlot = -1;
let entriesMade = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function ledgerFor(mint: string, slot: number): MintLedger {
  let led = ledgers.get(mint);
  if (led === undefined) {
    led = {
      createdSlot: slot,
      firstPrice: 0,
      lastPrice: 0,
      lastTradeSlot: slot,
      trades: 0,
      buySol: 0,
      sellSol: 0,
      biggestBuySol: 0,
      buyers: new Set<string>(),
      priceTrail: [],
    };
    ledgers.set(mint, led);
  }
  return led;
}

// Recent momentum: price now versus the oldest trail point at least `lookback` slots old.
function momentum(led: MintLedger, slot: number, lookback: number): number {
  for (const point of led.priceTrail) {
    if (point.slot <= slot - lookback && point.price > 0) {
      return led.lastPrice / point.price;
    }
  }
  return 1;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];

    // Record our own fills so exits measure from the real entry price.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy' && BigInt(fill.token_amount) > 0n) {
        const entryPrice = Number(BigInt(fill.quote_lamports)) / Number(BigInt(fill.token_amount));
        openTrades.set(fill.mint, { entryPrice, entrySlot: fill.slot, peakPrice: entryPrice });
      } else if (fill.side === 'sell') {
        openTrades.delete(fill.mint);
      }
    }

    // Fold this batch's events into the ledgers.
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        ledgerFor(event.mint, event.slot);
      } else if (event.event === 'TradeEvent') {
        const led = ledgerFor(event.mint, event.slot);
        const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        if (led.firstPrice === 0 && price > 0) led.firstPrice = price;
        if (price > 0) led.lastPrice = price;
        led.lastTradeSlot = event.slot;
        led.trades += 1;
        const sol = Number(BigInt(event.quote_amount)) / SOL;
        if (event.is_buy) {
          led.buySol += sol;
          if (sol > led.biggestBuySol) led.biggestBuySol = sol;
          if (led.buyers.size < 200) led.buyers.add(event.user);
        } else {
          led.sellSol += sol;
        }
        if (price > 0) {
          const trail = led.priceTrail;
          if (trail.length === 0 || trail[trail.length - 1].slot < event.slot) {
            trail.push({ slot: event.slot, price });
          } else {
            trail[trail.length - 1].price = price;
          }
          while (trail.length > 2 && trail[0].slot < slot - 900) trail.shift();
        }
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell') pendingSell.add(pending.order.mint);
      else pendingBuy.add(pending.order.mint);
    }

    // ---- exits first: freeing a slot matters more than opening a new one ----
    for (const [mint, holding] of state.positions) {
      if (pendingSell.has(mint)) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const curve = state.curves.get(mint);
      const led = ledgers.get(mint);
      const trade = openTrades.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      // Fall back to cost basis if the buy fill was somehow missed.
      const entryPrice =
        trade?.entryPrice ??
        (holding.token_amount > 0n ? Number(holding.cost_lamports) / Number(holding.token_amount) : price);
      const entrySlot = trade?.entrySlot ?? slot;
      const peak = Math.max(trade?.peakPrice ?? entryPrice, price);
      if (trade !== undefined) trade.peakPrice = peak;

      const ratio = price / entryPrice;
      const heldSlots = slot - entrySlot;
      const stale = led !== undefined && slot - led.lastTradeSlot > STALE_SLOTS;
      const shouldSell =
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (peak >= entryPrice * TRAIL_ARM && price <= peak * TRAIL_GIVEBACK) ||
        heldSlots >= MAX_HOLD_SLOTS ||
        stale;
      if (shouldSell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // ---- entries -------------------------------------------------------------
    // Pace guard: aim for roughly one fresh mint per 1200 slots so a 6-hour final
    // window (~54k slots) clears twenty distinct round trips with room to spare.
    // Behind pace, the quality filters loosen one step; far behind, another step.
    const elapsed = slot - firstSlot;
    const paceTarget = Math.min(35, Math.floor(elapsed / 1200));
    const behind = paceTarget - tradedMints.size;
    const loosen = behind > 8 ? 2 : behind > 4 ? 1 : 0;
    const minTrades = loosen === 2 ? 12 : loosen === 1 ? 20 : 45;
    const minBuyers = loosen === 2 ? 7 : loosen === 1 ? 11 : 25;
    const minBuyShare = loosen === 2 ? 0.6 : loosen === 1 ? 0.66 : 0.75;

    let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    if (freeSlots > 0 && entriesMade < MAX_ENTRIES) {
      // Rank this batch's traded mints by a simple quality score, best first.
      const seen = new Set<string>();
      const candidates: { mint: string; score: number; stakeLamports: bigint }[] = [];
      for (const event of batch.events) {
        if (event.event !== 'TradeEvent' || seen.has(event.mint)) continue;
        seen.add(event.mint);
        const mint = event.mint;
        if (tradedMints.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
        const led = ledgers.get(mint);
        const curve = state.curves.get(mint);
        if (led === undefined || curve === undefined || curve.complete) continue;

        const age = slot - led.createdSlot;
        if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
        const realReserveSol = Number(curve.real_quote_reserves) / SOL;
        if (realReserveSol < MIN_REAL_RESERVE_SOL || realReserveSol > MAX_REAL_RESERVE_SOL) continue;
        if (led.trades < minTrades || led.buyers.size < minBuyers) continue;
        const totalVolume = led.buySol + led.sellSol;
        if (totalVolume <= 0 || led.buySol / totalVolume < minBuyShare) continue;
        if (led.buySol > 0 && led.biggestBuySol / led.buySol > MAX_SINGLE_BUY_SHARE) continue;
        if (led.firstPrice <= 0 || led.lastPrice <= 0) continue;
        const run = led.lastPrice / led.firstPrice;
        if (run < MIN_PRICE_RUN || run > MAX_PRICE_RUN) continue;
        const recent = momentum(led, slot, 120);
        if (recent < 1.05) continue; // already rolling over in the last ~120 slots

        const cap = state.maxBuyLamports(mint);
        const stake = BigInt(Math.floor(STAKE_SOL * SOL));
        const amount = cap < stake ? cap : stake;
        if (amount < BigInt(Math.floor(MIN_STAKE_SOL * SOL))) continue;

        const score =
          led.buySol / totalVolume +
          Math.min(led.buyers.size, 40) / 100 +
          Math.min(recent - 1, 1) +
          Math.min(realReserveSol, 40) / 200;
        candidates.push({ mint, score, stakeLamports: amount });
      }
      candidates.sort((a, b) => b.score - a.score);

      for (const candidate of candidates) {
        if (freeSlots <= 0 || entriesMade >= MAX_ENTRIES) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (freeCash < candidate.stakeLamports + txFee) break;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: candidate.stakeLamports,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        tradedMints.add(candidate.mint);
        entriesMade += 1;
        freeSlots -= 1;
        freeCash -= candidate.stakeLamports + txFee;
      }
    }

    return orders;
  },
});
