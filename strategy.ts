// Paper-trading strategy for the Six-Hour Pump.fun Paper Trading Sprint.
//
// A launch sniper with a rug filter: it watches each new curve from its
// CreateEvent, scores it on creator behaviour, early flow and run-up, buys a
// small fixed stake when the filter passes, and then manages the position
// with a partial take-profit, a take-profit, a stop, a trailing stop, a
// maximum hold, and exits on developer sells, staleness or adverse flow.
//
// Pure function of the batches it is fed: no clock, no randomness, no I/O,
// no network. Two runs on the same replay agree exactly.

import {
  BPS,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/agentfun-bot.ts';

/** Every knob the strategy reads, in one place. */
export interface Params {
  minAge: number;
  maxAge: number;
  stakeLamports: bigint;
  minBuyLamports: bigint;
  maxAdds: number;
  addStepBps: number;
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
  maxSellRatioBps: number;
  maxBigSellBps: number;
  minRunupBps: number;
  maxRunupBps: number;
  flowWindow: number;
  minFlowLamports: bigint;
  minRecentBuyers: number;
  skipDevSold: boolean;
  buySlippageBps: number;
  tp1Bps: number;
  tp1PartBps: number;
  slAfterTp1Bps: number;
  tpBps: number;
  slBps: number;
  trailArmBps: number;
  trailBps: number;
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
  addStepBps: 0,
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
  maxSellRatioBps: 10_000,
  maxBigSellBps: 10_000,
  minRunupBps: 0,
  maxRunupBps: 1_000_000,
  flowWindow: 10,
  minFlowLamports: -1_000_000_000_000n,
  minRecentBuyers: 0,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tp1Bps: 1_000_000,
  tp1PartBps: 5_000,
  slAfterTp1Bps: 0,
  tpBps: 1_500,
  slBps: 5_000,
  trailArmBps: 1_000_000,
  trailBps: 1_000,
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

/** One trade remembered for the rolling flow window. */
interface WindowTrade {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

/** Everything remembered about one coin, from its CreateEvent on. */
interface CoinNote {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: WindowTrade[];
  buysSent: number;
  spentSent: bigint;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  done: boolean;
  complete: boolean;
}

/** Everything remembered about one open position. */
interface HeldNote {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
  tookTp1: boolean;
}

/** The bonding-curve fee taken on a sell, in basis points. */
const CURVE_FEE_BPS = 125n;

/** Integer ceiling division for non-negative values. */
function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

/**
 * Lamports a sale of `tokens` returns at reserves (vq, vt), after the
 * 125 bps curve fee (rounded up). The buy-side fee is not counted here;
 * the transaction fee is added by the caller.
 */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vq <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  if (gross <= 0n) return 0n;
  const fee = ceilDiv(gross * CURVE_FEE_BPS, BPS);
  const net = gross - fee;
  return net > 0n ? net : 0n;
}

function blankCoin(
  mint: Pubkey,
  slot: number,
  creator: Pubkey,
  vq0: bigint,
  vt0: bigint,
): CoinNote {
  return {
    mint,
    createSlot: slot,
    creator,
    vq0,
    vt0,
    devBuy: 0n,
    trades: 0,
    buyers: new Set<Pubkey>(),
    bought: 0n,
    soldByOthers: 0n,
    bigSellBps: 0n,
    devSold: false,
    lastTradeSlot: slot,
    recent: [],
    buysSent: 0,
    spentSent: 0n,
    lastBuyVq: 0n,
    lastBuyVt: 0n,
    lastBuySlot: 0,
    done: false,
    complete: false,
  };
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const p: Params = { ...DEFAULT_PARAMS, ...params };
  const coins = new Map<Pubkey, CoinNote>();
  const held = new Map<Pubkey, HeldNote>();
  const selling = new Set<Pubkey>();
  let filled = 0;
  let firstTime: number | null = null;
  let nowTime: number | null = null;

  /** Net flow and distinct recent buyers inside the flow window. */
  function flowOf(
    coin: CoinNote,
    nowSlot: number,
  ): { net: bigint; buyers: number } {
    const cutoff = nowSlot - p.flowWindow;
    let net = 0n;
    const wallets = new Set<Pubkey>();
    for (const t of coin.recent) {
      if (t.slot <= cutoff) continue;
      net += t.isBuy ? t.sol : -t.sol;
      if (t.isBuy && t.user !== coin.creator) wallets.add(t.user);
    }
    return { net, buyers: wallets.size };
  }

  /** How many pieces one order is split into, from the fill pacing. */
  function pieces(): number {
    let k = p.baseSplit;
    if (firstTime !== null && nowTime !== null) {
      const elapsed = Math.min(
        Math.max(nowTime - firstTime, 0),
        p.windowSeconds,
      );
      const dueNum = p.fillTarget * elapsed;
      const filledScaled = filled * p.windowSeconds;
      if (filledScaled < dueNum) {
        const behindScaled = dueNum - filledScaled;
        const farBehind =
          behindScaled * 100 > p.fillTarget * 15 * p.windowSeconds;
        k = Math.min(p.maxSplit, k + (farBehind ? 2 : 1));
      }
    }
    return Math.max(1, k);
  }

  /** Split a buy into at most `room` orders, keeping pieces chunky. */
  function pushBuys(
    orders: OrderInput[],
    mint: Pubkey,
    amount: bigint,
    room: number,
  ): void {
    let k = Math.min(pieces(), room);
    if (k <= 0 || amount <= 0n) return;
    while (k > 1 && amount / BigInt(k) < p.minPieceLamports) k -= 1;
    if (k <= 1) {
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: p.buySlippageBps,
      });
      return;
    }
    const each = amount / BigInt(k);
    for (let i = 0; i < k; i++) {
      const piece =
        i === k - 1 ? amount - each * BigInt(k - 1) : each;
      if (piece <= 0n) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: piece,
        max_slippage_bps: p.buySlippageBps,
      });
    }
  }

  /** Split a sell of `tokens` into at most `room` orders. */
  function pushSells(
    orders: OrderInput[],
    mint: Pubkey,
    tokens: bigint,
    room: number,
  ): void {
    const k = Math.min(pieces(), room);
    if (k <= 0 || tokens <= 0n) return;
    const each = tokens / BigInt(k);
    if (k <= 1 || each <= 0n) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: tokens,
        max_slippage_bps: 10000,
      });
      return;
    }
    for (let i = 0; i < k; i++) {
      const piece =
        i === k - 1 ? tokens - each * BigInt(k - 1) : each;
      if (piece <= 0n) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: piece,
        max_slippage_bps: 10000,
      });
    }
  }

  function hasPending(
    state: BotState,
    side: 'buy' | 'sell',
    mint: Pubkey,
  ): boolean {
    for (const po of state.pending.values()) {
      if (po.order.side === side && po.order.mint === mint) return true;
    }
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const nowSlot = state.slot;

      // (a) Fold every event into the per-coin notes, and (b) advance the
      // internal clock from the events' block times.
      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') {
          if (!coins.has(ev.mint)) {
            coins.set(
              ev.mint,
              blankCoin(
                ev.mint,
                ev.slot,
                ev.creator,
                BigInt(ev.virtual_quote_reserves),
                BigInt(ev.virtual_token_reserves),
              ),
            );
          }
        } else if (ev.event === 'TradeEvent') {
          let coin = coins.get(ev.mint);
          if (coin === undefined) {
            coin = blankCoin(
              ev.mint,
              ev.slot,
              ev.creator,
              BigInt(ev.virtual_quote_reserves),
              BigInt(ev.virtual_token_reserves),
            );
            coins.set(ev.mint, coin);
          }
          const sol = BigInt(ev.sol_amount);
          coin.trades += 1;
          coin.lastTradeSlot = ev.slot;
          coin.recent.push({
            slot: ev.slot,
            isBuy: ev.is_buy,
            sol,
            user: ev.user,
          });
          if (ev.is_buy) {
            coin.bought += sol;
            if (ev.user === coin.creator) {
              if (ev.slot === coin.createSlot) coin.devBuy += sol;
            } else {
              coin.buyers.add(ev.user);
            }
          } else if (ev.user === coin.creator) {
            coin.devSold = true;
          } else {
            coin.soldByOthers += sol;
            // Largest single non-creator sell, in bps of the real reserve
            // before that sell (post-trade reserve plus the sold amount).
            const before = BigInt(ev.real_quote_reserves) + sol;
            const bps = before > 0n ? (sol * BPS) / before : 0n;
            if (bps > coin.bigSellBps) coin.bigSellBps = bps;
          }
        } else if (ev.event === 'CompleteEvent') {
          const coin = coins.get(ev.mint);
          if (coin !== undefined) coin.complete = true;
        }
        const blockTime = ev.block_time;
        if (blockTime !== null && blockTime !== undefined) {
          if (firstTime === null) firstTime = blockTime;
          nowTime =
            nowTime === null ? blockTime : Math.max(nowTime, blockTime);
        }
      }

      // (c) Fold the fills in: system closes drop their tracking, filled
      // orders count toward the pacing target, and every non-rejected fill
      // adds its transaction fee to the position it belongs to.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') filled += 1;
        const h = held.get(f.mint);
        if (h !== undefined && f.status !== 'rejected') {
          h.txPaid += BigInt(f.tx_fee_lamports);
        }
        if (f.side === 'buy' && f.status === 'filled' && !held.has(f.mint)) {
          const coin = coins.get(f.mint);
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            devSoldAtOpen: coin !== undefined ? coin.devSold : false,
            tookTp1: false,
          });
        }
      }

      // (d) Drop stale bookkeeping: a coin is no longer "selling" once no
      // sell for it is pending, and a held note goes away once its position
      // is gone, it is not selling, and no buy for it is pending.
      for (const mint of [...selling]) {
        if (!hasPending(state, 'sell', mint)) selling.delete(mint);
      }
      for (const mint of [...held.keys()]) {
        if (state.positions.has(mint)) continue;
        if (selling.has(mint)) continue;
        if (hasPending(state, 'buy', mint)) continue;
        held.delete(mint);
      }

      // Exits first, before any new entry.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        let h = held.get(mint);
        if (h === undefined) {
          const coin0 = coins.get(mint);
          h = {
            openedSlot: nowSlot,
            txPaid: tx,
            best: 0n,
            devSoldAtOpen: coin0 !== undefined ? coin0.devSold : false,
            tookTp1: false,
          };
          held.set(mint, h);
        }
        let vq: bigint | null = null;
        let vt: bigint | null = null;
        for (const m of batch.marks) {
          if (m.mint === mint) {
            vq = BigInt(m.virtual_quote_reserves);
            vt = BigInt(m.virtual_token_reserves);
            break;
          }
        }
        if (vq === null || vt === null) {
          const curve = state.curves.get(mint);
          if (curve !== undefined) {
            vq = curve.virtual_quote_reserves;
            vt = curve.virtual_token_reserves;
          }
        }
        if (vq === null || vt === null) continue;
        const value = sellValue(pos.token_amount, vq, vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        const coin = coins.get(mint);
        let leave = false;
        if (basis > 0n) {
          // Partial take-profit first: sell a slice, keep the rest running.
          if (
            !h.tookTp1 &&
            value >= (basis * (BPS + BigInt(p.tp1Bps))) / BPS
          ) {
            const part = (pos.token_amount * BigInt(p.tp1PartBps)) / BPS;
            if (part > 0n && part < pos.token_amount) {
              orders.push({
                side: 'sell',
                mint,
                token_amount: part,
                max_slippage_bps: 10000,
              });
              selling.add(mint);
              h.tookTp1 = true;
              h.best = 0n;
              if (coin !== undefined) coin.done = true;
              continue;
            }
          }
          if (value >= (basis * (BPS + BigInt(p.tpBps))) / BPS) {
            leave = true;
          }
          if (!leave) {
            const stop = BigInt(h.tookTp1 ? p.slAfterTp1Bps : p.slBps);
            if (value <= (basis * (BPS - stop)) / BPS) leave = true;
          }
          if (
            !leave &&
            h.best >= (basis * (BPS + BigInt(p.trailArmBps))) / BPS &&
            value <= (h.best * (BPS - BigInt(p.trailBps))) / BPS
          ) {
            leave = true;
          }
        }
        if (!leave && nowSlot - h.openedSlot >= p.maxHold) leave = true;
        if (!leave && coin !== undefined) {
          if (p.exitOnDevSell && coin.devSold && !h.devSoldAtOpen) {
            leave = true;
          }
          if (!leave && nowSlot - coin.lastTradeSlot >= p.staleSlots) {
            leave = true;
          }
          if (!leave) {
            const fl = flowOf(coin, nowSlot);
            if (fl.net < -p.exitFlowLamports) leave = true;
          }
        }
        if (leave) {
          pushSells(orders, mint, pos.token_amount, cap - orders.length);
          selling.add(mint);
          if (coin !== undefined) coin.done = true;
        }
      }

      // Entries and adds.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const coin of coins.values()) {
        if (orders.length >= cap) break;
        if (coin.done || coin.complete) continue;
        const age = nowSlot - coin.createSlot;
        const isAdd = coin.buysSent > 0;
        if (!isAdd && age > p.maxAge) {
          coin.done = true;
          continue;
        }
        if (age < p.minAge) continue;
        if (isAdd) {
          if (coin.buysSent > p.maxAdds) continue;
          if (!state.positions.has(coin.mint)) continue;
          if (selling.has(coin.mint)) continue;
          if (hasPending(state, 'buy', coin.mint)) continue;
        } else if (open >= state.hello.caps.max_open_positions) {
          continue;
        }
        const curve = state.curves.get(coin.mint);
        if (curve === undefined || curve.complete) continue;
        if (coin.devSold && (p.skipDevSold || isAdd)) {
          if (!isAdd) coin.done = true;
          continue;
        }
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (isAdd) {
          if (nowSlot - coin.lastBuySlot < p.addDelay) continue;
          if (coin.lastBuyVq === 0n || coin.lastBuyVt === 0n) continue;
          // Skip unless the price is at least the last buy price grown by
          // addStepBps; cross-multiplied so no float is ever involved.
          const lhs = vq * coin.lastBuyVt * BPS;
          const rhs = coin.lastBuyVq * vt * (BPS + BigInt(p.addStepBps));
          if (lhs < rhs) continue;
          const fl = flowOf(coin, nowSlot);
          if (fl.net < p.addMinFlowLamports) continue;
          let amount = p.addLamports;
          const capBuy = state.maxBuyLamports(coin.mint);
          if (amount > capBuy) amount = capBuy;
          if (amount < p.minBuyLamports) continue;
          if (free < amount + 6n * tx) continue;
          pushBuys(orders, coin.mint, amount, cap - orders.length);
          free -= amount;
          coin.buysSent += 1;
          coin.spentSent += amount;
          coin.lastBuyVq = vq;
          coin.lastBuyVt = vt;
          coin.lastBuySlot = nowSlot;
          continue;
        }
        // Rug filter for a first entry.
        if (
          curve.real_quote_reserves < p.minRealSol ||
          curve.real_quote_reserves > p.maxRealSol
        ) {
          continue;
        }
        if (coin.devBuy < p.minDevBuy || coin.devBuy > p.maxDevBuy) continue;
        if (coin.trades < p.minTrades) continue;
        if (coin.buyers.size < p.minBuyers || coin.buyers.size > p.maxBuyers) {
          continue;
        }
        if (
          coin.bought > 0n &&
          coin.soldByOthers * BPS > coin.bought * BigInt(p.maxSellRatioBps)
        ) {
          continue;
        }
        if (coin.bigSellBps > BigInt(p.maxBigSellBps)) continue;
        if (vt === 0n || coin.vq0 === 0n) continue;
        const runup = (vq * coin.vt0 * BPS) / (vt * coin.vq0);
        if (runup < BigInt(p.minRunupBps) || runup > BigInt(p.maxRunupBps)) {
          continue;
        }
        const fl = flowOf(coin, nowSlot);
        if (fl.net < p.minFlowLamports || fl.buyers < p.minRecentBuyers) {
          continue;
        }
        const roomLamports = p.stakeLamports - coin.spentSent;
        if (roomLamports < p.minBuyLamports) continue;
        let amount = roomLamports;
        const capBuy = state.maxBuyLamports(coin.mint);
        if (amount > capBuy) amount = capBuy;
        if (amount < p.minBuyLamports) continue;
        if (free < amount + 6n * tx) continue;
        pushBuys(orders, coin.mint, amount, cap - orders.length);
        free -= amount;
        coin.buysSent += 1;
        coin.spentSent += amount;
        coin.lastBuyVq = vq;
        coin.lastBuyVt = vt;
        coin.lastBuySlot = nowSlot;
        open += 1;
      }

      return orders;
    },
  };
}
