// Paper-trading strategy for the Six-Hour Pump.fun Paper Trading Sprint.
//
// A launch sniper with a rug filter. For every new curve the strategy keeps a
// small book: who made it, what the creator did in the opening slot, how the
// early flow looks, and how far the price has run from its opening reserves.
// A coin only gets a buy when it clears every filter. The stake is small and
// fixed, exits are staged (a first partial take-profit, then a full
// take-profit, a stop-loss, a trailing stop once the position has run far, a
// max hold, plus exits when the dev sells, the coin goes quiet, or flow turns
// against it), and buys are paced across the six-hour window instead of
// bunching at the open. The strategy is a pure function of the batches it
// sees: no clock, no randomness, no I/O, so two runs on the same data agree
// exactly.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

// ---------------------------------------------------------------------------
// Parameters

/** Every knob the strategy reads. Lamport and basis-point amounts are bigint; counts and slots are numbers. */
export interface Params {
  minAge: number;
  maxAge: number;
  stakeLamports: bigint;
  minBuyLamports: bigint;
  maxAdds: number;
  addStepBps: bigint;
  addDelay: number;
  addLamports: bigint;
  addMinFlowLamports: bigint;
  minRealSol: bigint;
  maxRealSol: bigint;
  minDevBuy: bigint;
  maxDevBuy: bigint;
  minTrades: number;
  minBuyers: number;
  maxBuyers: number;
  maxSellRatioBps: bigint;
  maxBigSellBps: bigint;
  minRunupBps: bigint;
  maxRunupBps: bigint;
  flowWindow: number;
  minFlowLamports: bigint;
  minRecentBuyers: number;
  skipDevSold: boolean;
  buySlippageBps: number;
  tp1Bps: bigint;
  tp1PartBps: bigint;
  slAfterTp1Bps: bigint;
  tpBps: bigint;
  slBps: bigint;
  trailArmBps: bigint;
  trailBps: bigint;
  maxHold: number;
  exitOnDevSell: boolean;
  staleSlots: number;
  exitFlowLamports: bigint;
  fillTarget: number;
  windowSeconds: number;
  baseSplit: number;
  maxSplit: number;
  minPieceLamports: bigint;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 3,
  stakeLamports: 20_000_000n,
  minBuyLamports: 5_000_000n,
  maxAdds: 0,
  addStepBps: 0n,
  addDelay: 2,
  addLamports: 100_000_000n,
  addMinFlowLamports: 0n,
  minRealSol: 5_000_000_000n,
  maxRealSol: 30_000_000_000n,
  minDevBuy: 0n,
  maxDevBuy: 1_500_000_000n,
  minTrades: 0,
  minBuyers: 0,
  maxBuyers: 2,
  maxSellRatioBps: 10_000n,
  maxBigSellBps: 10_000n,
  minRunupBps: 0n,
  maxRunupBps: 1_000_000n,
  flowWindow: 10,
  minFlowLamports: -1_000_000_000_000n,
  minRecentBuyers: 0,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tp1Bps: 1_000_000n,
  tp1PartBps: 5_000n,
  slAfterTp1Bps: 0n,
  tpBps: 1_500n,
  slBps: 5_000n,
  trailArmBps: 1_000_000n,
  trailBps: 1_000n,
  maxHold: 400,
  exitOnDevSell: true,
  staleSlots: 100,
  exitFlowLamports: 1_000_000_000_000n,
  fillTarget: 300,
  windowSeconds: 21_600,
  baseSplit: 1,
  maxSplit: 6,
  minPieceLamports: 2_000_000n,
};

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

// ---------------------------------------------------------------------------
// Bookkeeping records

/** One trade, kept only while it can still fall inside the flow window. */
interface TradeNote {
  slot: number;
  buy: boolean;
  lamports: bigint;
  wallet: Pubkey;
}

/** Everything remembered about one coin, from its CreateEvent onward. */
interface CoinBook {
  mint: Pubkey;
  /** Slot of the CreateEvent; the first-seen slot while it is still unknown. */
  bornSlot: number;
  /** True once the CreateEvent has been seen and maker/startQ/startT are real. */
  createdSeen: boolean;
  maker: Pubkey;
  /** Opening reserves from the CreateEvent. */
  startQ: bigint;
  startT: bigint;
  /** Lamports the creator bought in the create slot only. */
  makerBuy: bigint;
  tradeCount: number;
  /** Non-creator wallets that have ever bought. */
  backers: Set<Pubkey>;
  boughtLamports: bigint;
  soldByRest: bigint;
  /** Largest single non-creator sell, in bps of the pre-trade real reserve. */
  worstSellBps: bigint;
  makerDumped: boolean;
  /** Slot of the latest trade (starts at the create slot). */
  lastSeenSlot: number;
  recent: TradeNote[];
  buysSent: number;
  spentSent: bigint;
  /** Reserves and slot of the last buy decision, for add-on pricing. */
  lastBuyQ: bigint;
  lastBuyT: bigint;
  lastBuySlot: number;
  /** Never buy this coin again. */
  closed: boolean;
  /** The curve completed: no more orders on it. */
  finished: boolean;
}

/** One open position, as the strategy tracks it. */
interface OpenLot {
  openedSlot: number;
  /** Tx fees paid on this position so far. */
  feesPaid: bigint;
  /** Best net value seen since opening, for the trailing stop. */
  peak: bigint;
  /** Whether the dev had already sold when the position was opened. */
  dumpedAtOpen: boolean;
  /** Whether the first partial take-profit has been taken. */
  partialTaken: boolean;
}

/** Net flow and distinct recent buyers inside the flow window. */
interface FlowView {
  net: bigint;
  wallets: number;
}

// ---------------------------------------------------------------------------
// Strategy

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const books = new Map<Pubkey, CoinBook>();
  const lots = new Map<Pubkey, OpenLot>();
  const exiting = new Set<Pubkey>();
  let fillsSeen = 0;
  let clockStart: number | null = null;
  let clockNow: number | null = null;

  /** Fetch a coin's book, opening one (as a placeholder) on first sight. */
  function bookFor(mint: Pubkey, slot: number): CoinBook {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        mint,
        bornSlot: slot,
        createdSeen: false,
        maker: '',
        startQ: 0n,
        startT: 0n,
        makerBuy: 0n,
        tradeCount: 0,
        backers: new Set(),
        boughtLamports: 0n,
        soldByRest: 0n,
        worstSellBps: 0n,
        makerDumped: false,
        lastSeenSlot: slot,
        recent: [],
        buysSent: 0,
        spentSent: 0n,
        lastBuyQ: 0n,
        lastBuyT: 0n,
        lastBuySlot: 0,
        closed: false,
        finished: false,
      };
      books.set(mint, b);
    }
    return b;
  }

  /**
   * What `tokens` are worth in lamports at reserves (vq, vt), after the
   * 125 bps curve fee, rounded up: q = tokens*vq/(vt+tokens), minus the fee.
   */
  function sellWorth(tokens: bigint, vq: bigint, vt: bigint): bigint {
    if (tokens <= 0n || vq <= 0n) return 0n;
    const q = (tokens * vq) / (vt + tokens);
    const fee = (q * 125n + 9_999n) / BPS;
    return q - fee;
  }

  /**
   * Flow inside the window: drop trades at or before (nowSlot - flowWindow),
   * then net buys minus sells and count the distinct non-creator buyers.
   */
  function flowOf(b: CoinBook, nowSlot: number): FlowView {
    const cutoff = nowSlot - params.flowWindow;
    let keep = 0;
    for (let i = 0; i < b.recent.length; i++) {
      if (b.recent[i].slot > cutoff) b.recent[keep++] = b.recent[i];
    }
    b.recent.length = keep;
    let net = 0n;
    const wallets = new Set<Pubkey>();
    for (const t of b.recent) {
      net += t.buy ? t.lamports : -t.lamports;
      if (t.buy && t.wallet !== b.maker) wallets.add(t.wallet);
    }
    return { net, wallets: wallets.size };
  }

  /**
   * How many pieces to split an order into. Starts at baseSplit; once the
   * internal clock is running, it grows when filled orders lag the target
   * pace (fillTarget fills spread over windowSeconds), by 1 normally and by
   * 2 when the lag is over 15% of the target, capped at maxSplit.
   */
  function splitCount(): number {
    if (clockStart === null || clockNow === null) return params.baseSplit;
    let elapsed = clockNow - clockStart;
    if (elapsed < 0) elapsed = 0;
    if (elapsed > params.windowSeconds) elapsed = params.windowSeconds;
    const dueScaled = params.fillTarget * elapsed;
    const seenScaled = fillsSeen * params.windowSeconds;
    if (seenScaled >= dueScaled) return params.baseSplit;
    const behindScaled = dueScaled - seenScaled;
    const extra = behindScaled * 100 > params.fillTarget * 15 * params.windowSeconds ? 2 : 1;
    const n = params.baseSplit + extra;
    return n > params.maxSplit ? params.maxSplit : n;
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint === mint) return true;
    }
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell' && p.order.mint === mint) return true;
    }
    return false;
  }

  /**
   * Split a buy of `amount` lamports into at most `cap - orders.length`
   * pieces, shrinking the piece count while a piece would fall under
   * minPieceLamports; the last piece takes the remainder.
   */
  function pushBuys(orders: OrderInput[], cap: number, mint: Pubkey, amount: bigint): void {
    const room = cap - orders.length;
    if (room <= 0) return;
    let k = splitCount();
    if (k > room) k = room;
    while (k > 1 && amount / BigInt(k) < params.minPieceLamports) k--;
    if (k <= 1) {
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: params.buySlippageBps });
      return;
    }
    const piece = amount / BigInt(k);
    for (let i = 0; i < k; i++) {
      const q = i === k - 1 ? amount - piece * BigInt(k - 1) : piece;
      orders.push({ side: 'buy', mint, quote_lamports: q, max_slippage_bps: params.buySlippageBps });
    }
  }

  /**
   * Split a full sell of `tokens` into at most `cap - orders.length`
   * pieces; a zero-sized piece means one whole order instead, and the last
   * piece takes the remainder.
   */
  function pushSells(orders: OrderInput[], cap: number, mint: Pubkey, tokens: bigint): void {
    const room = cap - orders.length;
    if (room <= 0 || tokens <= 0n) return;
    let k = splitCount();
    if (k > room) k = room;
    const piece = tokens / BigInt(k);
    if (piece === 0n) {
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
      return;
    }
    for (let i = 0; i < k; i++) {
      const t = i === k - 1 ? tokens - piece * BigInt(k - 1) : piece;
      orders.push({ side: 'sell', mint, token_amount: t, max_slippage_bps: 10_000 });
    }
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const nowSlot = state.slot;

    // (a) Fold every event into its coin's book, and (b) advance the clock
    // from the events' block times (first seen sets the start, then the max).
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (clockStart === null) clockStart = e.block_time;
        if (clockNow === null || e.block_time > clockNow) clockNow = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const b = bookFor(e.mint, e.slot);
        if (!b.createdSeen) {
          b.createdSeen = true;
          b.bornSlot = e.slot;
          b.maker = e.creator;
          b.startQ = BigInt(e.virtual_quote_reserves);
          b.startT = BigInt(e.virtual_token_reserves);
        }
      } else if (e.event === 'TradeEvent') {
        const b = bookFor(e.mint, e.slot);
        const sol = BigInt(e.sol_amount);
        b.tradeCount++;
        b.lastSeenSlot = e.slot;
        b.recent.push({ slot: e.slot, buy: e.is_buy, lamports: sol, wallet: e.user });
        if (e.user === b.maker) {
          if (e.is_buy) {
            if (e.slot === b.bornSlot) b.makerBuy += sol;
          } else {
            b.makerDumped = true;
          }
        } else if (e.is_buy) {
          b.backers.add(e.user);
          b.boughtLamports += sol;
        } else {
          b.soldByRest += sol;
          const pre = BigInt(e.real_quote_reserves) + sol;
          const bps = pre > 0n ? (sol * BPS) / pre : 0n;
          if (bps > b.worstSellBps) b.worstSellBps = bps;
        }
      } else {
        // CompleteEvent: the curve migrated, its tradable life is over.
        bookFor(e.mint, e.slot).finished = true;
      }
    }

    // (c) Fold the fills in. A client_id starting with '_' is a harness
    // close (complete/flatten/writeoff): drop the tracking and move on, it
    // is not one of our fills. A filled order counts toward the pace; a
    // non-rejected fill adds its tx fee to the lot it belongs to; a filled
    // buy with no lot yet opens one.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        lots.delete(f.mint);
        exiting.delete(f.mint);
        continue;
      }
      if (f.status === 'filled') fillsSeen++;
      const lot = lots.get(f.mint);
      if (lot !== undefined && f.status !== 'rejected') {
        lot.feesPaid += BigInt(f.tx_fee_lamports);
      }
      if (f.status === 'filled' && f.side === 'buy' && lot === undefined) {
        const b = books.get(f.mint);
        lots.set(f.mint, {
          openedSlot: f.slot,
          feesPaid: BigInt(f.tx_fee_lamports),
          peak: 0n,
          dumpedAtOpen: b?.makerDumped ?? false,
          partialTaken: false,
        });
      }
    }

    // (d) Housekeeping: a mint stops being "exiting" once no sell is still
    // pending on it, and a lot is dropped once its position is gone, nothing
    // is exiting, and no buy is pending either.
    for (const mint of [...exiting]) {
      if (!hasPendingSell(state, mint)) exiting.delete(mint);
    }
    for (const [mint] of [...lots]) {
      if (!state.positions.has(mint) && !exiting.has(mint) && !hasPendingBuy(state, mint)) {
        lots.delete(mint);
      }
    }

    // Exits first, then entries.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (exiting.has(mint)) continue;
      const b = books.get(mint);
      let lot = lots.get(mint);
      if (lot === undefined) {
        lot = {
          openedSlot: nowSlot,
          feesPaid: tx,
          peak: 0n,
          dumpedAtOpen: b?.makerDumped ?? false,
          partialTaken: false,
        };
        lots.set(mint, lot);
      }
      const mark = batch.marks.find((m) => m.mint === mint);
      const curve = state.curves.get(mint);
      const vq = mark !== undefined ? BigInt(mark.virtual_quote_reserves) : curve?.virtual_quote_reserves;
      const vt = mark !== undefined ? BigInt(mark.virtual_token_reserves) : curve?.virtual_token_reserves;
      if (vq === undefined || vt === undefined) continue;
      const value = sellWorth(pos.token_amount, vq, vt) - tx;
      const basis = pos.cost_lamports + lot.feesPaid;
      if (value > lot.peak) lot.peak = value;
      if (basis > 0n) {
        // (i) First take-profit: sell a slice, then leave the rest alone.
        if (!lot.partialTaken && value >= (basis * (BPS + params.tp1Bps)) / BPS) {
          const part = (pos.token_amount * params.tp1PartBps) / BPS;
          if (part > 0n && part < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            exiting.add(mint);
            lot.partialTaken = true;
            lot.peak = 0n;
            if (b !== undefined) b.closed = true;
            continue;
          }
        }
        // (ii) Full take-profit.
        if (value >= (basis * (BPS + params.tpBps)) / BPS) {
          pushSells(orders, cap, mint, pos.token_amount);
          exiting.add(mint);
          if (b !== undefined) b.closed = true;
          continue;
        }
        // (iii) Stop-loss (tighter once the first slice is out).
        const stop = lot.partialTaken ? params.slAfterTp1Bps : params.slBps;
        if (value <= (basis * (BPS - stop)) / BPS) {
          pushSells(orders, cap, mint, pos.token_amount);
          exiting.add(mint);
          if (b !== undefined) b.closed = true;
          continue;
        }
        // (iv) Trailing stop, armed only after a big run.
        if (lot.peak >= (basis * (BPS + params.trailArmBps)) / BPS && value <= (lot.peak * (BPS - params.trailBps)) / BPS) {
          pushSells(orders, cap, mint, pos.token_amount);
          exiting.add(mint);
          if (b !== undefined) b.closed = true;
          continue;
        }
      }
      // Max hold.
      if (nowSlot - lot.openedSlot >= params.maxHold) {
        pushSells(orders, cap, mint, pos.token_amount);
        exiting.add(mint);
        if (b !== undefined) b.closed = true;
        continue;
      }
      if (b !== undefined) {
        // The dev sold after we opened, and had not sold before.
        if (params.exitOnDevSell && b.makerDumped && !lot.dumpedAtOpen) {
          pushSells(orders, cap, mint, pos.token_amount);
          exiting.add(mint);
          b.closed = true;
          continue;
        }
        // Gone quiet.
        if (nowSlot - b.lastSeenSlot >= params.staleSlots) {
          pushSells(orders, cap, mint, pos.token_amount);
          exiting.add(mint);
          b.closed = true;
          continue;
        }
        // Flow turned hard against us.
        if (flowOf(b, nowSlot).net < -params.exitFlowLamports) {
          pushSells(orders, cap, mint, pos.token_amount);
          exiting.add(mint);
          b.closed = true;
          continue;
        }
      }
    }

    // Entries (and add-ons).
    let free = state.freeCashLamports() - tx * BigInt(orders.length);
    let open = state.committedPositionCount();
    const maxOpen = state.hello.caps.max_open_positions;

    for (const b of books.values()) {
      if (orders.length >= cap) break;
      if (b.closed || b.finished) continue;
      const age = nowSlot - b.bornSlot;
      const isAdd = b.buysSent > 0;
      if (!isAdd && age > params.maxAge) {
        b.closed = true;
        continue;
      }
      if (age < params.minAge) continue;
      if (isAdd) {
        if (b.buysSent > params.maxAdds) continue;
        if (!state.positions.has(b.mint)) continue;
        if (exiting.has(b.mint)) continue;
        if (hasPendingBuy(state, b.mint)) continue;
      } else if (open >= maxOpen) {
        continue;
      }
      const curve = state.curves.get(b.mint);
      if (curve === undefined || curve.complete) continue;
      if (b.makerDumped && (params.skipDevSold || isAdd)) {
        if (!isAdd) b.closed = true;
        continue;
      }
      const vq = curve.virtual_quote_reserves;
      const vt = curve.virtual_token_reserves;
      if (isAdd) {
        if (nowSlot - b.lastBuySlot < params.addDelay) continue;
        // The price must have stepped up since the last buy: compare
        // vq/vt against lastBuyQ/lastBuyT * (10000+addStep)/10000 by
        // cross-multiplication, so no float ever appears.
        if (vq * b.lastBuyT * BPS < b.lastBuyQ * vt * (BPS + params.addStepBps)) continue;
        if (flowOf(b, nowSlot).net < params.addMinFlowLamports) continue;
        const capBuy = state.maxBuyLamports(b.mint);
        const amount = params.addLamports < capBuy ? params.addLamports : capBuy;
        if (amount < params.minBuyLamports) continue;
        if (free < amount + 6n * tx) continue;
        pushBuys(orders, cap, b.mint, amount);
        free -= amount;
        b.buysSent++;
        b.spentSent += amount;
        b.lastBuyQ = vq;
        b.lastBuyT = vt;
        b.lastBuySlot = nowSlot;
        continue;
      }
      // Fresh entry: the rug filter, every check must pass.
      if (curve.real_quote_reserves < params.minRealSol || curve.real_quote_reserves > params.maxRealSol) continue;
      if (b.makerBuy < params.minDevBuy || b.makerBuy > params.maxDevBuy) continue;
      if (b.tradeCount < params.minTrades) continue;
      if (b.backers.size < params.minBuyers || b.backers.size > params.maxBuyers) continue;
      if (b.boughtLamports > 0n && b.soldByRest * BPS > b.boughtLamports * params.maxSellRatioBps) continue;
      if (b.worstSellBps > params.maxBigSellBps) continue;
      if (b.startQ === 0n || b.startT === 0n || vt === 0n) continue;
      const runup = (vq * b.startT * BPS) / (vt * b.startQ);
      if (runup < params.minRunupBps || runup > params.maxRunupBps) continue;
      const flow = flowOf(b, nowSlot);
      if (flow.net < params.minFlowLamports || flow.wallets < params.minRecentBuyers) continue;
      const room = params.stakeLamports - b.spentSent;
      if (room < params.minBuyLamports) continue;
      const capBuy = state.maxBuyLamports(b.mint);
      const amount = room < capBuy ? room : capBuy;
      if (amount < params.minBuyLamports) continue;
      if (free < amount + 6n * tx) continue;
      pushBuys(orders, cap, b.mint, amount);
      free -= amount;
      b.buysSent++;
      b.spentSent += amount;
      b.lastBuyQ = vq;
      b.lastBuyT = vt;
      b.lastBuySlot = nowSlot;
      open++;
    }

    return orders;
  }

  return { onBatch };
}
