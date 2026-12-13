// Selective launch sniper for pumpfun-replay/v2. Entry door, from dev
// tape grid work judged on both halves: buy only inside the first
// three slots, at least 1 SOL real reserve, exactly two non-creator
// buyers (a crowd at birth is the bundle), creator buy at most
// 0.75 SOL, no creator sell. The first cut burned half a SOL in fees
// over ~590 fills; the creator cap and a trailing stop (arm +15%,
// give back 8%) were the changes that raised net and shrank the
// losing half. Wider targets, tighter stops, fewer adds tested worse.
// Guardrail cover: six hours needs round trips on 20 launches and the
// strict filter projects ~19, so behind a 24-per-100k-slots pace the
// buyer rule relaxes to 1-3 wallets at 0.02 SOL with no adds. The
// reserve floor never relaxes: orders cap at 1% of real reserve, so
// a thinner curve cannot take the 0.01 SOL round-trip buy.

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

interface FlowPrint {
  slot: number;
  buy: boolean;
  sol: bigint;
}

interface Launch {
  mint: Pubkey;
  born: number;
  creator: Pubkey;
  creatorBuy: bigint;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  worstSellBps: bigint;
  creatorSold: boolean;
  flowPrints: FlowPrint[];
  buysSent: number;
  lastBuySlot: number;
  lastQuote: bigint;
  lastTokens: bigint;
  filler: boolean;
  done: boolean;
}

interface OpenPosition {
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

function exitValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const launches = new Map<Pubkey, Launch>();
  const openPositions = new Map<Pubkey, OpenPosition>();
  const exitSent = new Set<Pubkey>();
  const minBuy = BigInt(P.minBuyLamports);
  let windowStart = -1;
  let roundTrips = 0;

  function absorbEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        launches.set(e.mint, {
          mint: e.mint, born: e.slot, creator: e.creator, creatorBuy: 0n,
          buyers: new Set(), bought: 0n, soldByOthers: 0n, worstSellBps: 0n,
          creatorSold: false, flowPrints: [], buysSent: 0, lastBuySlot: 0,
          lastQuote: 0n, lastTokens: 1n, filler: false, done: false,
        });
        continue;
      }
      const launch = launches.get(e.mint);
      if (!launch) continue;
      if (e.event !== 'TradeEvent') {
        launch.done = true; // completion: curve is closed to us
        continue;
      }
      const sol = BigInt(e.sol_amount);
      launch.flowPrints.push({ slot: e.slot, buy: e.is_buy, sol });
      if (e.is_buy) {
        launch.bought += sol;
        // Only the creator buy in the birth slot counts against the cap;
        // later creator buys are just another buyer we do not track.
        if (e.user === launch.creator && e.slot === launch.born) launch.creatorBuy += sol;
        else if (e.user !== launch.creator) launch.buyers.add(e.user);
      } else if (e.user === launch.creator) {
        launch.creatorSold = true;
      } else {
        launch.soldByOthers += sol;
        const before = BigInt(e.real_quote_reserves) + sol;
        if (before > 0n) {
          const share = (sol * BPS) / before;
          if (share > launch.worstSellBps) launch.worstSellBps = share;
        }
      }
    }
  }

  // Net signed flow over the last few slots; adds only happen while
  // strangers are still net buying, not while we would be the bid.
  function signedFlow(launch: Launch, slot: number): bigint {
    const cutoff = slot - P.flowWindowSlots;
    let drop = 0;
    while (drop < launch.flowPrints.length && launch.flowPrints[drop]!.slot <= cutoff) drop++;
    if (drop) launch.flowPrints.splice(0, drop);
    let net = 0n;
    for (const t of launch.flowPrints) net += t.buy ? t.sol : -t.sol;
    return net;
  }

  function orderPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  function reconcileFills(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        // Harness-side settlement (forced close etc.): count the round
        // trip and stop tracking the position as ours to exit.
        if (openPositions.delete(f.mint)) roundTrips++;
        exitSent.delete(f.mint);
        continue;
      }
      const position = openPositions.get(f.mint);
      if (f.status !== 'rejected' && position) position.fees += BigInt(f.tx_fee_lamports);
      if (f.side === 'buy' && f.status === 'filled' && !position) {
        openPositions.set(f.mint, {
          opened: f.slot,
          fees: BigInt(f.tx_fee_lamports),
          creatorSoldAtOpen: launches.get(f.mint)?.creatorSold ?? false,
          peakBps: 0n,
        });
      }
      if (f.side === 'sell' && f.status === 'filled' && openPositions.delete(f.mint)) roundTrips++;
    }
    for (const mint of [...exitSent]) {
      if (!orderPending(state, mint, 'sell')) exitSent.delete(mint);
    }
    for (const mint of [...openPositions.keys()]) {
      if (!state.positions.has(mint) && !exitSent.has(mint) && !orderPending(state, mint, 'buy')) {
        openPositions.delete(mint);
      }
    }
  }
  function exitOrders(state: BotState, batch: Batch, cap: number): OrderInput[] {
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) {
      marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
    }
    for (const [mint, position] of state.positions) {
      if (orders.length >= cap) break;
      if (exitSent.has(mint)) continue;
      const launch = launches.get(mint);
      let heldPosition = openPositions.get(mint);
      if (!heldPosition) {
        heldPosition = { opened: state.slot, fees: txFee, creatorSoldAtOpen: launch?.creatorSold ?? false, peakBps: 0n };
        openPositions.set(mint, heldPosition);
      }
      let mark = marks.get(mint);
      if (!mark) {
        const curve = state.curves.get(mint);
        if (!curve) continue;
        mark = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
      }
      // Value the whole position as one sell, net of curve fee and the
      // exit transaction fee, against cost plus every fee already paid.
      // Triggers on gross marks fired late on exactly the launches that
      // were bleeding fees through adds.
      const value = exitValue(position.token_amount, mark.vq, mark.vt) - txFee;
      const basis = position.cost_lamports + heldPosition.fees;
      let leave = state.slot - heldPosition.opened >= P.maxHoldSlots;
      if (basis > 0n) {
        const gainBps = ((value - basis) * BPS) / basis;
        if (gainBps > heldPosition.peakBps) heldPosition.peakBps = gainBps;
        if (gainBps >= BigInt(P.takeProfitBps)) leave = true;
        if (gainBps <= -BigInt(P.stopLossBps)) leave = true;
        if (heldPosition.peakBps >= BigInt(P.trailArmBps) && gainBps <= heldPosition.peakBps - BigInt(P.trailDropBps)) {
          leave = true;
        }
      }
      // Creator selling into our hold ends the thesis on the spot,
      // whatever the mark says; waiting for the stop was strictly worse.
      if (launch?.creatorSold && !heldPosition.creatorSoldAtOpen) leave = true;
      if (!leave) continue;
      orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10_000 });
      exitSent.add(mint);
      if (launch) launch.done = true;
    }
    return orders;
  }

  // Behind pace once the window is old enough to judge (25k slots) and
  // finished launches project under the 24-per-window target. The target
  // sits above the 20-launch guardrail so a late dry spell still clears.
  function paceLagging(state: BotState): boolean {
    if (windowStart < 0) return false;
    const elapsed = state.slot - windowStart;
    if (elapsed < 25_000) return false;
    return roundTrips * P.paceWindowSlots < P.paceCoins * elapsed;
  }

  return {
    onBatch(state, batch) {
      if (windowStart < 0) windowStart = state.slot;
      absorbEvents(batch);
      reconcileFills(state, batch);
      const cap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      // Exits first: a slot spent not selling a dying launch costs more
      // than a slot spent not buying a new one.
      const orders = exitOrders(state, batch, cap);
      const relaxed = paceLagging(state);

      let freeCash = state.freeCashLamports() - txFee * BigInt(orders.length);
      let openCount = state.committedPositionCount();

      for (const launch of launches.values()) {
        if (orders.length >= cap) break;
        if (launch.done) continue;
        const age = state.slot - launch.born;
        const isScaleIn = launch.buysSent > 0;
        if (!isScaleIn && age > P.entryAgeSlots) {
          launch.done = true; // launch window passed; never revisit
          continue;
        }
        if (isScaleIn) {
          if (launch.filler || launch.buysSent > P.maxAdds) continue;
          if (!state.positions.has(launch.mint) || exitSent.has(launch.mint)) continue;
          if (orderPending(state, launch.mint, 'buy')) continue;
        } else if (openCount >= state.hello.caps.max_open_positions) {
          continue;
        }
        const curve = state.curves.get(launch.mint);
        if (!curve || curve.complete) continue;
        if (launch.creatorSold) {
          if (!isScaleIn) launch.done = true;
          continue;
        }
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;

        if (isScaleIn) {
          if (state.slot - launch.lastBuySlot < P.addDelaySlots) continue;
          // Price floor: still within 20% of the last buy's curve price.
          // Averaging into a launch that already halved was the single
          // most expensive habit in the early grids.
          const floor = BigInt(10_000 + P.addFloorBps);
          if (vq * launch.lastTokens * BPS < launch.lastQuote * vt * floor) continue;
          if (signedFlow(launch, state.slot) <= 0n) continue;
          const amount = BigInt(P.addLamports) < state.maxBuyLamports(launch.mint)
            ? BigInt(P.addLamports)
            : state.maxBuyLamports(launch.mint);
          if (amount < minBuy || freeCash < amount + txFee * 6n) continue;
          orders.push({ side: 'buy', mint: launch.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
          freeCash -= amount + txFee;
          launch.buysSent++;
          launch.lastQuote = vq;
          launch.lastTokens = vt;
          launch.lastBuySlot = state.slot;
          continue;
        }

        const reserve = curve.real_quote_reserves;
        if (reserve < BigInt(P.minReserveLamports) || reserve > BigInt(P.maxReserveLamports)) continue;
        if (launch.creatorBuy > BigInt(P.maxCreatorBuyLamports)) continue;
        const buyerShapeOk = relaxed
          ? launch.buyers.size >= 1 && launch.buyers.size <= 3
          : launch.buyers.size === P.requiredBuyers;
        if (!buyerShapeOk) continue;
        // Someone already dumping more than all buys combined, or one
        // sell that took the whole reserve share, means the launch is
        // being exited, not discovered.
        if (launch.bought > 0n && launch.soldByOthers > launch.bought) continue;
        if (launch.worstSellBps > BPS) continue;
        const isPaceFiller = relaxed && launch.buyers.size !== P.requiredBuyers;
        const wanted = BigInt(isPaceFiller ? P.paceBuyLamports : P.firstBuyLamports);
        const capBuy = state.maxBuyLamports(launch.mint);
        const amount = wanted < capBuy ? wanted : capBuy;
        if (amount < minBuy || freeCash < amount + txFee * 6n) continue;
        orders.push({ side: 'buy', mint: launch.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
        freeCash -= amount + txFee;
        launch.buysSent++;
        launch.filler = isPaceFiller;
        launch.lastQuote = vq;
        launch.lastTokens = vt;
        launch.lastBuySlot = state.slot;
        openCount++;
      }
      return orders;
    },
  };
}
