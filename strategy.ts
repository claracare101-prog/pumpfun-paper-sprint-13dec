// Selective launch sniper for pumpfun-replay/v2.
//
// Why so picky at the door: on the dev tape almost every launch is either
// bundled, instantly dumped, or both. The only entry shape that kept
// paying was a coin bought inside its first three slots, already holding
// at least 1 SOL of real reserve, with exactly two non-creator buyers
// (a crowd at birth usually means the bundle wallets), a creator buy no
// bigger than 0.75 SOL, and no creator sell yet. Loosening any of those
// added fills and fees faster than it added winners.
//
// The first cut of this bot proved the point the hard way: same door,
// but seven adds on every coin and a plain +25%/-25% exit. It burned
// over half a SOL in fees across ~590 fills and the block surrogates
// lost 19 of 20. Two changes survived grid work on the dev tape, judged
// on both halves rather than the total: the 0.75 SOL creator cap (mint
// count 98 -> 75, net up, losing half smaller) and a trailing stop that
// arms at +15% and gives back 8%, which banks runners the fixed target
// used to watch round-trip. Wider targets, tighter stops, fewer adds:
// all tested worse, so they are not here.
//
// Guardrail cover: the scored window is six hours and needs round
// trips on 20 coins. The strict filter projects to roughly 19, so when
// finished coins fall behind a 24-per-100k-slots pace the buyer rule
// relaxes to 1-3 wallets at a token 0.02 SOL with no adds, purely to
// bank round trips, and tightens again once pace recovers. The reserve
// floor never relaxes: orders are capped at 1% of real reserve, so a
// curve under 1 SOL cannot even take the 0.01 SOL buy that makes a
// round trip count.
//
// Tuning ledger (dev tape, both halves checked, not just the total):
// - entry age 3 slots: age 5+ bought coins whose first pump was over.
// - reserve floor 1 SOL: below it the 1%-of-reserve order cap cannot
//   reach the 0.01 SOL a guardrail round trip needs, so those fills
//   only paid fees.
// - exactly 2 buyers: 1 buyer was usually the creator's second wallet,
//   3+ was the bundle arriving together; both shapes lost on dev.
// - creator cap 0.75 SOL: the single best knob found. At 2.5 SOL the
//   bot kept buying creator-loaded launches that dumped on schedule.
// - first buy 0.2 SOL, adds 0.12 SOL x7: bigger first buys paid curve
//   fees on coins that never moved; fewer adds left runners underweight.
// - add floor -20% and net-flow gate: averaging down into a halved
//   coin was the most expensive habit in the early grids, and adds
//   while strangers net-sell meant being the exit liquidity.
// - TP +25% / SL -25%: wider targets round-tripped, tighter stops
//   shook out of coins that then ran; 25/25 was the dev optimum.
// - trailing arm +15%, give back 8%: banks the runner shape this
//   market actually produces (fast spike, fast dump) instead of
//   watching a fixed target get touched and lost.
// - time stop 100 slots: past that, a launch that has not moved is
//   dead weight occupying one of five position slots.
// - pace filler 24/100k slots at 0.02 SOL: insurance for the 20-coin
//   guardrail in a quiet six hours, sized to cost almost nothing.
// Numbers this produced on the dev tape are in the README; the final
// window is recorded after entries close, so none of this is a
// forecast, only the least-bad shape the evidence supported.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  entryAgeSlots: number;
  firstBuyLamports: number;
  addLamports: number;
  maxAdds: number;
  addDelaySlots: number;
  addFloorBps: number;
  minBuyLamports: number;
  minReserveLamports: number;
  maxReserveLamports: number;
  maxCreatorBuyLamports: number;
  requiredBuyers: number;
  flowWindowSlots: number;
  takeProfitBps: number;
  stopLossBps: number;
  trailArmBps: number;
  trailDropBps: number;
  maxHoldSlots: number;
  paceWindowSlots: number;
  paceCoins: number;
  paceBuyLamports: number;
}

export const DEFAULT_PARAMS: Params = {
  entryAgeSlots: 3,
  firstBuyLamports: 200_000_000,
  addLamports: 120_000_000,
  maxAdds: 7,
  addDelaySlots: 2,
  addFloorBps: -2_000,
  minBuyLamports: 5_000_000,
  minReserveLamports: 1_000_000_000,
  maxReserveLamports: 30_000_000_000,
  maxCreatorBuyLamports: 750_000_000,
  requiredBuyers: 2,
  flowWindowSlots: 10,
  takeProfitBps: 2_500,
  stopLossBps: 2_500,
  trailArmBps: 1_500,
  trailDropBps: 800,
  maxHoldSlots: 100,
  paceWindowSlots: 100_000,
  paceCoins: 24,
  paceBuyLamports: 20_000_000,
};

interface RecentTrade {
  slot: number;
  buy: boolean;
  sol: bigint;
}

interface Coin {
  mint: Pubkey;
  born: number;
  creator: Pubkey;
  creatorBuy: bigint;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  worstSellBps: bigint;
  creatorSold: boolean;
  recent: RecentTrade[];
  buysSent: number;
  lastBuySlot: number;
  lastQuote: bigint;
  lastTokens: bigint;
  filler: boolean;
  done: boolean;
}

interface Holding {
  opened: number;
  fees: bigint;
  creatorSoldAtOpen: boolean;
  peakBps: bigint; // best mark-to-basis gain seen so far, bps over basis
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

// Curve fee charged on the way out; used only to value a position the
// way the harness would settle it, so exit triggers see net numbers.
const CURVE_FEE_BPS = 125n;

function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const holdings = new Map<Pubkey, Holding>();
  const selling = new Set<Pubkey>();
  const minBuy = BigInt(P.minBuyLamports);
  let firstSlot = -1;
  let completed = 0;

  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint, born: e.slot, creator: e.creator, creatorBuy: 0n,
          buyers: new Set(), bought: 0n, soldByOthers: 0n, worstSellBps: 0n,
          creatorSold: false, recent: [], buysSent: 0, lastBuySlot: 0,
          lastQuote: 0n, lastTokens: 1n, filler: false, done: false,
        });
        continue;
      }
      const coin = coins.get(e.mint);
      if (!coin) continue;
      if (e.event !== 'TradeEvent') {
        coin.done = true; // completion: curve is closed to us
        continue;
      }
      const sol = BigInt(e.sol_amount);
      coin.recent.push({ slot: e.slot, buy: e.is_buy, sol });
      if (e.is_buy) {
        coin.bought += sol;
        // Only the creator buy in the birth slot counts against the cap;
        // later creator buys are just another buyer we do not track.
        if (e.user === coin.creator && e.slot === coin.born) coin.creatorBuy += sol;
        else if (e.user !== coin.creator) coin.buyers.add(e.user);
      } else if (e.user === coin.creator) {
        coin.creatorSold = true;
      } else {
        coin.soldByOthers += sol;
        const before = BigInt(e.real_quote_reserves) + sol;
        if (before > 0n) {
          const share = (sol * BPS) / before;
          if (share > coin.worstSellBps) coin.worstSellBps = share;
        }
      }
    }
  }

  // Net signed flow over the last few slots; adds only happen while
  // strangers are still net buying, not while we would be the bid.
  function netFlow(coin: Coin, slot: number): bigint {
    const cutoff = slot - P.flowWindowSlots;
    let drop = 0;
    while (drop < coin.recent.length && coin.recent[drop]!.slot <= cutoff) drop++;
    if (drop) coin.recent.splice(0, drop);
    let net = 0n;
    for (const t of coin.recent) net += t.buy ? t.sol : -t.sol;
    return net;
  }

  function pending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  function noteFills(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        // Harness-side settlement (forced close etc.): count the round
        // trip and stop tracking the position as ours to exit.
        if (holdings.delete(f.mint)) completed++;
        selling.delete(f.mint);
        continue;
      }
      const held = holdings.get(f.mint);
      if (f.status !== 'rejected' && held) held.fees += BigInt(f.tx_fee_lamports);
      if (f.side === 'buy' && f.status === 'filled' && !held) {
        holdings.set(f.mint, {
          opened: f.slot,
          fees: BigInt(f.tx_fee_lamports),
          creatorSoldAtOpen: coins.get(f.mint)?.creatorSold ?? false,
          peakBps: 0n,
        });
      }
      if (f.side === 'sell' && f.status === 'filled' && holdings.delete(f.mint)) completed++;
    }
    for (const mint of [...selling]) {
      if (!pending(state, mint, 'sell')) selling.delete(mint);
    }
    for (const mint of [...holdings.keys()]) {
      if (!state.positions.has(mint) && !selling.has(mint) && !pending(state, mint, 'buy')) {
        holdings.delete(mint);
      }
    }
  }
  function exits(state: BotState, batch: Batch, cap: number): OrderInput[] {
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) {
      marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
    }
    for (const [mint, position] of state.positions) {
      if (orders.length >= cap) break;
      if (selling.has(mint)) continue;
      const coin = coins.get(mint);
      let held = holdings.get(mint);
      if (!held) {
        held = { opened: state.slot, fees: txFee, creatorSoldAtOpen: coin?.creatorSold ?? false, peakBps: 0n };
        holdings.set(mint, held);
      }
      let mark = marks.get(mint);
      if (!mark) {
        const curve = state.curves.get(mint);
        if (!curve) continue;
        mark = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
      }
      // Value the whole position as one sell, net of curve fee and the
      // exit transaction fee, against cost plus every fee already paid.
      // Triggers on gross marks fired late on exactly the coins that
      // were bleeding fees through adds.
      const value = sellValue(position.token_amount, mark.vq, mark.vt) - txFee;
      const basis = position.cost_lamports + held.fees;
      let leave = state.slot - held.opened >= P.maxHoldSlots;
      if (basis > 0n) {
        const gainBps = ((value - basis) * BPS) / basis;
        if (gainBps > held.peakBps) held.peakBps = gainBps;
        if (gainBps >= BigInt(P.takeProfitBps)) leave = true;
        if (gainBps <= -BigInt(P.stopLossBps)) leave = true;
        if (held.peakBps >= BigInt(P.trailArmBps) && gainBps <= held.peakBps - BigInt(P.trailDropBps)) {
          leave = true;
        }
      }
      // Creator selling into our hold ends the thesis on the spot,
      // whatever the mark says; waiting for the stop was strictly worse.
      if (coin?.creatorSold && !held.creatorSoldAtOpen) leave = true;
      if (!leave) continue;
      orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10_000 });
      selling.add(mint);
      if (coin) coin.done = true;
    }
    return orders;
  }

  // Behind pace once the window is old enough to judge (25k slots) and
  // finished coins project under the 24-per-window target. The target
  // sits above the 20-coin guardrail so a late dry spell still clears.
  function behindPace(state: BotState): boolean {
    if (firstSlot < 0) return false;
    const elapsed = state.slot - firstSlot;
    if (elapsed < 25_000) return false;
    return completed * P.paceWindowSlots < P.paceCoins * elapsed;
  }

  return {
    onBatch(state, batch) {
      if (firstSlot < 0) firstSlot = state.slot;
      ingest(batch);
      noteFills(state, batch);
      const cap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      // Exits first: a slot spent not selling a dying coin costs more
      // than a slot spent not buying a new one.
      const orders = exits(state, batch, cap);
      const loose = behindPace(state);

      let freeCash = state.freeCashLamports() - txFee * BigInt(orders.length);
      let open = state.committedPositionCount();

      for (const coin of coins.values()) {
        if (orders.length >= cap) break;
        if (coin.done) continue;
        const age = state.slot - coin.born;
        const isAdd = coin.buysSent > 0;
        if (!isAdd && age > P.entryAgeSlots) {
          coin.done = true; // launch window passed; never revisit
          continue;
        }
        if (isAdd) {
          if (coin.filler || coin.buysSent > P.maxAdds) continue;
          if (!state.positions.has(coin.mint) || selling.has(coin.mint)) continue;
          if (pending(state, coin.mint, 'buy')) continue;
        } else if (open >= state.hello.caps.max_open_positions) {
          continue;
        }
        const curve = state.curves.get(coin.mint);
        if (!curve || curve.complete) continue;
        if (coin.creatorSold) {
          if (!isAdd) coin.done = true;
          continue;
        }
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;

        if (isAdd) {
          if (state.slot - coin.lastBuySlot < P.addDelaySlots) continue;
          // Price floor: still within 20% of the last buy's curve price.
          // Averaging into a coin that already halved was the single
          // most expensive habit in the early grids.
          const floor = BigInt(10_000 + P.addFloorBps);
          if (vq * coin.lastTokens * BPS < coin.lastQuote * vt * floor) continue;
          if (netFlow(coin, state.slot) <= 0n) continue;
          const amount = BigInt(P.addLamports) < state.maxBuyLamports(coin.mint)
            ? BigInt(P.addLamports)
            : state.maxBuyLamports(coin.mint);
          if (amount < minBuy || freeCash < amount + txFee * 6n) continue;
          orders.push({ side: 'buy', mint: coin.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
          freeCash -= amount + txFee;
          coin.buysSent++;
          coin.lastQuote = vq;
          coin.lastTokens = vt;
          coin.lastBuySlot = state.slot;
          continue;
        }

        const reserve = curve.real_quote_reserves;
        if (reserve < BigInt(P.minReserveLamports) || reserve > BigInt(P.maxReserveLamports)) continue;
        if (coin.creatorBuy > BigInt(P.maxCreatorBuyLamports)) continue;
        const buyersOk = loose
          ? coin.buyers.size >= 1 && coin.buyers.size <= 3
          : coin.buyers.size === P.requiredBuyers;
        if (!buyersOk) continue;
        // Someone already dumping more than all buys combined, or one
        // sell that took the whole reserve share, means the launch is
        // being exited, not discovered.
        if (coin.bought > 0n && coin.soldByOthers > coin.bought) continue;
        if (coin.worstSellBps > BPS) continue;
        const isFiller = loose && coin.buyers.size !== P.requiredBuyers;
        const wanted = BigInt(isFiller ? P.paceBuyLamports : P.firstBuyLamports);
        const capBuy = state.maxBuyLamports(coin.mint);
        const amount = wanted < capBuy ? wanted : capBuy;
        if (amount < minBuy || freeCash < amount + txFee * 6n) continue;
        orders.push({ side: 'buy', mint: coin.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
        freeCash -= amount + txFee;
        coin.buysSent++;
        coin.filler = isFiller;
        coin.lastQuote = vq;
        coin.lastTokens = vt;
        coin.lastBuySlot = state.slot;
        open++;
      }
      return orders;
    },
  };
}
