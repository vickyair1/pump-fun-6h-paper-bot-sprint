// Pump.fun 6H Paper Bot Sprint — surge-pyramid bot.
//
// The bot reads the replay stream (hello, then one batch per slot carrying
// events, marks, fills and the account) and answers each batch with orders.
// Three entry shapes share one position manager:
//
//   launch  — a fresh curve with broad early buying and a creator who has
//             put real SOL in but not taken any out;
//   surge   — a curve whose recent net inflow is a large share of its real
//             reserve while its price is climbing;
//   pullback— a curve that already ran hard, gave back part of the move,
//             and is seeing inflow again.
//
// Entries start at the per-batch size cap (1% of real reserve) and pyramid:
// while the position is in profit and inflow continues, each batch adds
// another cap-sized buy up to a maximum stake. Exits are a hard stop, a
// profit ladder that banks part of the position at set multiples, a trailing
// stop once the position has run, a time stop, and an exit when the creator
// dumps or inflow reverses hard.
//
// A breadth tier spends minimum-size buys on decent fresh curves the main
// tier passes on, so the 20-coin round-trip guardrail holds even in a quiet
// six hours. It never uses the last position slot.
//
// Deterministic: no clock, no randomness; every iteration is over
// insertion-ordered maps or a sort with a mint tie-break, so two runs of
// the same tape produce byte-identical orders.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

const sol = (x: number): bigint => BigInt(Math.round(x * 1_000_000_000));

export interface Params {
  // launch entry
  launchAge: number;
  launchCreatorMin: number;
  launchCreatorMax: number;
  launchReserveMin: number;
  launchReserveMax: number;
  launchTrades: number;
  launchBuyers: number;
  launchFlow5: number;
  launchUpMin: number; // price vs create, fraction (e.g. 0.1 = +10%); -1 disables
  launchUpMax: number; // -1 disables
  launchMaxBuyShare: number; // largest single buy / total buy volume; -1 disables
  launchMaxSellVol: number; // cumulative sell SOL tolerated; -1 disables
  // surge entry
  surgeOn: boolean;
  surgeAgeMin: number;
  surgeAgeMax: number;
  surgeReserveMin: number;
  surgeReserveMax: number;
  surgeBuyers: number;
  surgeWindow: number;
  surgeFlowSol: number;
  surgeFlowPct: number; // of real reserve
  surgeMom: number; // price gain over the window, fraction
  surgeUpMin: number; // price vs create, fraction
  // pullback entry
  pbOn: boolean;
  pbAgeMax: number;
  pbReserveMin: number;
  pbPeakMin: number; // peak price vs create, fraction gain
  pbDropMin: number; // pullback from peak, fraction
  pbDropMax: number;
  pbFlow3: number;
  // shared entry gates
  maxCreatorSoldFrac: number; // creator sells / creator buys tolerated at entry
  reenter: boolean;
  // pyramid
  maxStake: number;
  addProfit: number; // position multiple minus 1 required to add (0 = any profit)
  addFlowWindow: number;
  addFlowMin: number; // net SOL over the window required to add
  addAgeMax: number;
  addWhileDown: boolean; // allow adds before the position is in profit, early only
  addDownAge: number;
  // exits
  stopLoss: number; // fraction
  trailArm: number; // multiple-1 at which trailing starts
  trailDrop: number; // fall from peak equity of the position, fraction
  tp1Gain: number; tp1Frac: number;
  tp2Gain: number; tp2Frac: number;
  tp3Gain: number; tp3Frac: number;
  maxHold: number;
  creatorDumpFrac: number; // creator sell after entry / creator buys -> exit (0 disables)
  reversalPct: number; // net outflow over 5 slots as share of reserve -> exit (0 disables)
  staleSlots: number; // no trades for this long while under water -> exit (0 disables)
  // breadth tier
  breadthOn: boolean;
  breadthAgeMin: number;
  breadthAge: number;
  breadthBuyers: number;
  breadthCreatorMin: number;
  breadthCreatorMax: number;
  breadthReserveMin: number;
  breadthReserveMax: number;
  breadthFlow5: number;
  breadthNetMin: number; // cumulative net SOL gate (negative disables)
  breadthStake: number;
  breadthTp: number;
  breadthSl: number;
  breadthHold: number;
  breadthUpgrade: boolean;
  // stake scaling / recycling / reentry / ride sleeve
  stakeEquityFrac: number; // stake cap as share of current equity (0 = fixed maxStake only)
  stakeAbsCap: number;
  timeStopSlots: number; // exit if held this long and mult below 1+timeStopMult (0 disables)
  timeStopMult: number;
  reAgeMax: number;
  reFlow5: number;
  reBuyers: number;
  reDip: number; // price at least this far below peak for reentry
  reCooldown: number;
  reMomMin: number; // momentum reentry: 5-slot price gain at least this (999 disables)
  rideOn: boolean;
  rideRqMin: number;
  rideRqMax: number;
  rideFlow5: number;
  rideAgeMax: number;
  rideBuyers: number;
  // price-based exits / burst exit
  tpPriceGain: number; // exit all when price >= first-fill price * (1+g); -1 disables
  priceTrailArm: number;
  priceTrailDrop: number; // -1 disables price trailing
  burstPct: number; // sell flow over burstWindow >= pct of reserve -> exit; 0 disables
  burstWindow: number;
  // bundle-flush entry
  flushOn: boolean;
  flushEarlyBuyers: number;
  flushSoldFrac: number;
  flushDip: number;
  flushFlow3: number;
  flushAgeMax: number;
  flushRqMin: number;
  // creator history gate (launch)
  creatorPriorBestMin: number; // -1 disables
  creatorPriorAllowNew: boolean;
  // ride-tier exits
  rideTpGain: number;
  rideTrailArm: number;
  rideTrailDrop: number;
  rideHold: number;
  tpPriceFrac: number; // fraction sold at price TP (1 = all)
  stakeRqFrac: number; // stake cap also limited to this share of real reserve (0 disables)
  primeMult: number; // stake multiplier for prime launch entries
  evictOn: boolean;
  evictMultMax: number;
  evictMinHold: number;
  evictScoreMin: number;
  // execution
  slippageBps: number;
  sellSlippageBps: number; // -1 = same as slippageBps
  minBuy: number;
  // push extensions
  smartChunk: boolean; // cap a full sell at the curve's real-reserve token limit
  useMarkCap: boolean; // pyramid adds may use the mark-based per-batch cap
  stakeEquityCap: number; // equity used for stake scaling is capped here (0 = uncapped)
  stakeBuyerCap: number; // stake cap also limited per distinct buyer (0 disables)
  reStakeMult: number; // stake multiplier for reentries
  ridePrimeMult: number; // stake multiplier for prime ride entries
  ridePrimeMbs: number; // prime ride: largest buy share ceiling
  ridePrimeBuyers: number; // prime ride: minimum distinct buyers
  primeAgeMax: number; // prime launch: maximum age in slots
  primeMaxBuyShare: number; // prime launch: largest buy share ceiling
  primeSellVolMax: number; // prime launch: cumulative sell SOL tolerated
  rideTpFrac: number; // fraction sold at ride take-profit (1 = all)
  rideTpRqMin: number; // ride partial harvest only at/above this real reserve (SOL); below it the ride take-profit sells all
  creatorDumpMinSpent: number; // creator-dump exit only for positions with at least this much SOL spent (smaller positions ride through creator sells)
  breadthMaxSlots: number; // maximum concurrent breadth positions
}

export const DEFAULT_PARAMS: Params = {
  launchAge: 8,
  launchCreatorMin: 0.25,
  launchCreatorMax: 1.9,
  launchReserveMin: 5,
  launchReserveMax: 120,
  launchTrades: 5,
  launchBuyers: 5,
  launchFlow5: 0.3,
  launchUpMin: 0,
  launchUpMax: -1,
  launchMaxBuyShare: 0.5,
  launchMaxSellVol: 0.2,
  surgeOn: false,
  surgeAgeMin: 3,
  surgeAgeMax: 90,
  surgeReserveMin: 3,
  surgeReserveMax: 120,
  surgeBuyers: 5,
  surgeWindow: 5,
  surgeFlowSol: 0.4,
  surgeFlowPct: 0.04,
  surgeMom: 0.05,
  surgeUpMin: 0.1,
  pbOn: false,
  pbAgeMax: 600,
  pbReserveMin: 10,
  pbPeakMin: 1.0,
  pbDropMin: 0.2,
  pbDropMax: 0.55,
  pbFlow3: 0.05,
  maxCreatorSoldFrac: 0.05,
  reenter: true,
  maxStake: 3,
  addProfit: -0.01,
  addFlowWindow: 5,
  addFlowMin: -999,
  addAgeMax: 600,
  addWhileDown: true,
  addDownAge: 300,
  stopLoss: 0.29,
  trailArm: 0.15,
  trailDrop: 0.08,
  tp1Gain: 0.16, tp1Frac: 0.35,
  tp2Gain: 0.8, tp2Frac: 0.4,
  tp3Gain: 3.0, tp3Frac: 0,
  maxHold: 800,
  creatorDumpFrac: 0.0001,
  reversalPct: 0,
  staleSlots: 60,
  breadthOn: true,
  breadthAgeMin: 2,
  breadthAge: 300,
  breadthBuyers: 1,
  breadthCreatorMin: 0.05,
  breadthCreatorMax: 3.0,
  breadthReserveMin: 0.5,
  breadthReserveMax: 80,
  breadthFlow5: -999,
  breadthNetMin: -999,
  breadthStake: 0.015,
  breadthTp: 0.08,
  breadthSl: 0.08,
  breadthHold: 30,
  breadthUpgrade: false,
  stakeEquityFrac: 0.48,
  stakeAbsCap: 30,
  timeStopSlots: 0,
  timeStopMult: 0.03,
  reAgeMax: 1200,
  reFlow5: 0.05,
  reBuyers: 4,
  reDip: 0.02,
  reCooldown: 0,
  reMomMin: 0.02,
  rideOn: true,
  rideRqMin: 35,
  rideRqMax: 78,
  rideFlow5: 0.2,
  rideAgeMax: 2000,
  rideBuyers: 8,
  tpPriceGain: 0.2,
  priceTrailArm: 0.15,
  priceTrailDrop: -1,
  burstPct: 0,
  burstWindow: 2,
  flushOn: false,
  flushEarlyBuyers: 8,
  flushSoldFrac: 0.5,
  flushDip: 0.25,
  flushFlow3: 0.05,
  flushAgeMax: 300,
  flushRqMin: 5,
  creatorPriorBestMin: -1,
  creatorPriorAllowNew: true,
  rideTpGain: 0.14,
  rideTrailArm: 0.15,
  rideTrailDrop: 0.08,
  rideHold: 400,
  tpPriceFrac: 1,
  stakeRqFrac: 0.85,
  primeMult: 3,
  evictOn: false,
  evictMultMax: 1.0,
  evictMinHold: 40,
  evictScoreMin: 1.5,
  slippageBps: 5000,
  sellSlippageBps: 10000,
  minBuy: 0.01,
  smartChunk: true,
  useMarkCap: true,
  stakeEquityCap: 30,
  stakeBuyerCap: 0,
  reStakeMult: 2,
  ridePrimeMult: 2,
  ridePrimeMbs: 0.2,
  ridePrimeBuyers: 20,
  primeAgeMax: 3,
  primeMaxBuyShare: 0.3,
  primeSellVolMax: 0,
  rideTpFrac: 0.8,
  rideTpRqMin: 45,
  creatorDumpMinSpent: 2,
  breadthMaxSlots: 2,
};

interface FlowRec { slot: number; net: bigint }
interface PriceRec { slot: number; price: number }

interface Tracked {
  born: number;
  creator: Pubkey;
  creatorBought: bigint;
  creatorSold: bigint;
  trades: number;
  netCum: bigint;
  buyVol: bigint;
  sellVol: bigint;
  maxBuy: bigint;
  buyers: Set<Pubkey>;
  flow: FlowRec[];
  prices: PriceRec[];
  price0: number;
  pricePeak: number;
  lastTradeSlot: number;
  feeBps: bigint;
  complete: boolean;
  entered: boolean;
  breadthDone: boolean;
  lastExitSlot: number;
  exits: number;
  earlyBuyers: Set<Pubkey>;
  earlyVol: bigint;
  earlySoldVol: bigint;
  sellFlow: FlowRec[];
  creatorPriorBest: number;
  creatorPriorLaunches: number;
  creatorSoldAtEntry: bigint;
}

interface Position {
  spent: bigint; // buys + tx fees, all fills
  realized: bigint; // sell proceeds - tx fees, all fills
  firstFill: number;
  peakEquity: bigint; // max of realized + liquidation value
  tpStage: number;
  tier: 'main' | 'breadth' | 'ride';
  creatorSoldAtEntry: bigint;
  firstPrice: number;
  peakPrice: number;
  pricePartialDone: boolean;
  ridePartialDone: boolean;
  stakeMult: number;
}

const priceOf = (vq: bigint, vt: bigint): number => (vt === 0n ? 0 : Number(vq) / Number(vt));

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const book = new Map<Pubkey, Tracked>();
  const creatorStats = new Map<Pubkey, { launches: number; bestUp: number }>();
  const positions = new Map<Pubkey, Position>();
  const tiers = new Map<Pubkey, 'main' | 'breadth' | 'ride'>();
  const exiting = new Set<Pubkey>();
  const partialPending = new Set<Pubkey>();
  const primeMints = new Set<Pubkey>();
  const scoreMults = new Map<Pubkey, number>();
  // Candidate-scan skip: every entry shape needs recent flow (window <=
  // maxFlowWin) or youth (breadth/launch age bounds), so a curve with no
  // trade for longer than that and older than the young bound cannot
  // qualify. Guarded so the swept parameter surface stays exact.
  const skipOk = p.launchFlow5 > 0 && p.rideFlow5 > 0 && p.reFlow5 > 0 && p.pbFlow3 > 0 && p.flushFlow3 > 0 && p.surgeFlowSol > 0;
  const maxFlowWin = Math.max(5, p.surgeWindow);
  const youngAge = Math.max(p.breadthAge, p.launchAge);

  const pendingBuy = (state: BotState, mint: Pubkey): bigint => {
    let s = 0n;
    for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'buy') s += BigInt(po.order.quote_lamports);
    return s;
  };
  const pendingSell = (state: BotState, mint: Pubkey): boolean => {
    for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') return true;
    return false;
  };

  const flowOver = (t: Tracked, slot: number, window: number): bigint => {
    let s = 0n;
    for (let i = t.flow.length - 1; i >= 0; i--) {
      const r = t.flow[i]!;
      if (r.slot <= slot - window) break;
      s += r.net;
    }
    return s;
  };
  const priceAgo = (t: Tracked, slot: number, window: number): number => {
    let best = t.price0;
    for (let i = t.prices.length - 1; i >= 0; i--) {
      const r = t.prices[i]!;
      if (r.slot <= slot - window) { best = r.price; break; }
      best = r.price;
    }
    return best;
  };

  const liquidation = (tokens: bigint, vq: bigint, vt: bigint, feeBps: bigint): bigint => {
    if (tokens <= 0n || vt <= 0n) return 0n;
    const gross = (tokens * vq) / (vt + tokens);
    return gross - (gross * feeBps + BPS - 1n) / BPS;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = state.slot;
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          if (!book.has(e.mint)) {
            const cs = creatorStats.get(e.creator) ?? { launches: 0, bestUp: -1 };
            creatorStats.set(e.creator, cs);
            const pr = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
            book.set(e.mint, {
              born: e.slot, creator: e.creator, creatorBought: 0n, creatorSold: 0n,
              trades: 0, netCum: 0n, buyVol: 0n, sellVol: 0n, maxBuy: 0n, buyers: new Set(), flow: [], prices: [{ slot: e.slot, price: pr }],
              price0: pr, pricePeak: pr, lastTradeSlot: e.slot, feeBps: 125n,
              complete: false, entered: false, breadthDone: false, creatorSoldAtEntry: 0n, lastExitSlot: -1_000_000, exits: 0,
              earlyBuyers: new Set(), earlyVol: 0n, earlySoldVol: 0n, sellFlow: [],
              creatorPriorBest: creatorStats.get(e.creator)?.bestUp ?? -1,
              creatorPriorLaunches: creatorStats.get(e.creator)?.launches ?? 0,
            });
            cs.launches += 1;
          }
        } else if (e.event === 'TradeEvent') {
          const t = book.get(e.mint);
          if (t === undefined) continue;
          t.trades += 1;
          t.lastTradeSlot = e.slot;
          const amt = BigInt(e.sol_amount);
          t.flow.push({ slot: e.slot, net: e.is_buy ? amt : -amt });
          t.netCum += e.is_buy ? amt : -amt;
          if (!e.is_buy) { t.sellFlow.push({ slot: e.slot, net: amt }); if (t.sellFlow.length > 200) t.sellFlow.splice(0, t.sellFlow.length - 200); }
          if (e.slot - t.born <= 2 && e.is_buy) { t.earlyVol += amt; if (e.user !== t.creator) t.earlyBuyers.add(e.user); }
          if (!e.is_buy && t.earlyBuyers.has(e.user)) t.earlySoldVol += amt;
          if (t.flow.length > 600) t.flow.splice(0, t.flow.length - 600);
          if (e.is_buy) {
            t.buyVol += amt;
            if (amt > t.maxBuy) t.maxBuy = amt;
            if (e.user !== t.creator) t.buyers.add(e.user);
            if (e.user === t.creator) t.creatorBought += amt;
          } else {
            t.sellVol += amt;
            if (e.user === t.creator) t.creatorSold += amt;
          }
          const pr = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          if (pr > 0) {
            t.prices.push({ slot: e.slot, price: pr });
            if (t.prices.length > 600) t.prices.splice(0, t.prices.length - 600);
            if (pr > t.pricePeak) {
              t.pricePeak = pr;
              const cs = creatorStats.get(t.creator);
              if (cs !== undefined && t.price0 > 0) cs.bestUp = Math.max(cs.bestUp, pr / t.price0 - 1);
            }
          }
          const fb = BigInt(e.fee_basis_points) + BigInt(e.creator_fee_basis_points);
          if (fb > 0n) t.feeBps = fb;
        } else {
          const t = book.get(e.mint);
          if (t !== undefined) t.complete = true;
        }
      }

      const txFee = state.txFeeLamports();
      const replyCap = state.hello.caps.max_orders_per_batch;
      const maxOpen = state.hello.caps.max_open_positions;
      const orders: OrderInput[] = [];
      const reserves = new Map<Pubkey, { vq: bigint; vt: bigint; rq: bigint }>();
      for (const m of batch.marks) reserves.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves), rq: BigInt(m.real_quote_reserves) });
      const markOf = (mint: Pubkey) => {
        let mk = reserves.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv !== undefined) mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves, rq: cv.real_quote_reserves };
        }
        return mk;
      };

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) { positions.delete(f.mint); exiting.delete(f.mint); partialPending.delete(f.mint); tiers.delete(f.mint); continue; }
        if (f.status !== 'filled') {
          if (f.side === 'sell') { exiting.delete(f.mint); partialPending.delete(f.mint); }
          continue;
        }
        if (f.side === 'buy') {
          const o = positions.get(f.mint);
          if (o === undefined) {
            const t = book.get(f.mint);
            positions.set(f.mint, {
              spent: BigInt(f.quote_lamports) + BigInt(f.tx_fee_lamports), realized: 0n,
              firstFill: f.slot, peakEquity: 0n, tpStage: 0,
              tier: tiers.get(f.mint) ?? 'main', creatorSoldAtEntry: t?.creatorSoldAtEntry ?? 0n,
              firstPrice: t !== undefined && t.prices.length > 0 ? t.prices[t.prices.length - 1]!.price : 0,
              peakPrice: t !== undefined && t.prices.length > 0 ? t.prices[t.prices.length - 1]!.price : 0,
              pricePartialDone: false, ridePartialDone: false,
              stakeMult: scoreMults.get(f.mint) ?? (primeMints.has(f.mint) ? p.primeMult : 1),
            });
          } else {
            o.spent += BigInt(f.quote_lamports) + BigInt(f.tx_fee_lamports);
          }
        } else {
          const o = positions.get(f.mint);
          if (o !== undefined) o.realized += BigInt(f.quote_lamports) - BigInt(f.tx_fee_lamports);
          partialPending.delete(f.mint);
          if (!state.positions.has(f.mint)) {
            positions.delete(f.mint); exiting.delete(f.mint); tiers.delete(f.mint);
            const t = book.get(f.mint);
            if (t !== undefined) { t.lastExitSlot = f.slot; t.exits += 1; if (p.reenter) { t.entered = false; t.breadthDone = false; } }
          }
        }
      }
      for (const mint of [...positions.keys()]) {
        if (!state.positions.has(mint) && !pendingSell(state, mint) && pendingBuy(state, mint) === 0n) {
          positions.delete(mint); tiers.delete(mint); exiting.delete(mint); partialPending.delete(mint);
          const t = book.get(mint);
          if (t !== undefined && p.reenter) { t.entered = false; t.breadthDone = false; }
        }
      }
      // A sell that never reported back must not wedge the position: if no
      // sell is pending, the exit flags clear and the exit logic retries.
      for (const mint of [...exiting]) if (!pendingSell(state, mint)) exiting.delete(mint);
      for (const mint of [...partialPending]) if (!pendingSell(state, mint)) partialPending.delete(mint);
      // Prune coins too old for any entry shape and not held, so the
      // candidate scan stays over live curves only.
      const pruneAge = Math.max(p.pbAgeMax, p.surgeAgeMax, p.addAgeMax, p.breadthAge, p.rideAgeMax, p.reAgeMax, p.flushAgeMax) + 200;
      for (const [mint, t] of book) {
        if (slot - t.born > pruneAge && !state.positions.has(mint) && pendingBuy(state, mint) === 0n && !pendingSell(state, mint)) book.delete(mint);
      }

      const equityOf = (mint: Pubkey): { equity: bigint; value: bigint } | null => {
        const pos = state.positions.get(mint);
        const o = positions.get(mint);
        const mk = markOf(mint);
        if (pos === undefined || o === undefined || mk === undefined) return null;
        const t = book.get(mint);
        const value = liquidation(pos.token_amount, mk.vq, mk.vt, t?.feeBps ?? 125n) - txFee;
        return { equity: o.realized + value, value };
      };

      // ---- exits ----
      for (const [mint, pos] of state.positions) {
        if (orders.length >= replyCap) break;
        if (exiting.has(mint) || partialPending.has(mint) || pendingSell(state, mint)) continue;
        const o = positions.get(mint);
        const t = book.get(mint);
        if (o === undefined || t === undefined) continue;
        const eq = equityOf(mint);
        if (eq === null) continue;
        if (eq.equity > o.peakEquity) o.peakEquity = eq.equity;
        const spent = o.spent;
        if (spent <= 0n) continue;
        const mult = Number(eq.equity) / Number(spent);
        const mkNow = markOf(mint);
        const rqNow = mkNow !== undefined ? Number(mkNow.rq) / 1e9 : 0;
        const sellAll = (why: boolean) => {
          if (!why) return false;
          if (p.smartChunk && mkNow !== undefined && mkNow.vq > mkNow.rq && mkNow.rq > 0n) {
            const tMax = (mkNow.rq * mkNow.vt) / (mkNow.vq - mkNow.rq);
            if (pos.token_amount > tMax && tMax > 0n) {
              orders.push({ side: 'sell', mint, token_amount: tMax, max_slippage_bps: p.sellSlippageBps >= 0 ? p.sellSlippageBps : p.slippageBps });
              partialPending.add(mint);
              return true;
            }
          }
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps >= 0 ? p.sellSlippageBps : p.slippageBps });
          exiting.add(mint);
          return true;
        };
        const priceNow = t.prices.length > 0 ? t.prices[t.prices.length - 1]!.price : 0;
        if (priceNow > o.peakPrice) o.peakPrice = priceNow;
        if (o.tier === 'ride') {
          if (mult >= 1 + p.rideTpGain && !o.ridePartialDone) {
            if (p.rideTpFrac >= 1 || rqNow < p.rideTpRqMin) { if (sellAll(true)) continue; }
            const sellTokens = (pos.token_amount * BigInt(Math.round(p.rideTpFrac * 10_000))) / BPS;
            if (sellTokens > 0n && sellTokens < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: p.sellSlippageBps >= 0 ? p.sellSlippageBps : p.slippageBps });
              partialPending.add(mint);
              o.ridePartialDone = true;
              continue;
            }
            o.ridePartialDone = true;
          }
          if (sellAll(mult <= 1 - p.stopLoss)) continue;
          if (mult >= 1 + p.rideTrailArm && o.peakEquity > 0n && Number(eq.equity) <= Number(o.peakEquity) * (1 - p.rideTrailDrop)) { if (sellAll(true)) continue; }
          if (sellAll(slot - o.firstFill >= p.rideHold)) continue;
          if (sellAll(t.creatorSold > o.creatorSoldAtEntry)) continue;
          continue;
        }
        if (p.tpPriceGain > 0 && o.firstPrice > 0 && priceNow >= o.firstPrice * (1 + p.tpPriceGain) && !o.pricePartialDone) {
          if (p.tpPriceFrac >= 1) { if (sellAll(true)) continue; }
          const sellTokens = (pos.token_amount * BigInt(Math.round(p.tpPriceFrac * 10_000))) / BPS;
          if (sellTokens > 0n && sellTokens < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: p.sellSlippageBps >= 0 ? p.sellSlippageBps : p.slippageBps });
            partialPending.add(mint);
            o.pricePartialDone = true;
            continue;
          }
          o.pricePartialDone = true;
        }
        if (p.priceTrailDrop > 0 && o.firstPrice > 0 && o.peakPrice >= o.firstPrice * (1 + p.priceTrailArm) && priceNow <= o.peakPrice * (1 - p.priceTrailDrop)) { if (sellAll(true)) continue; }
        if (p.burstPct > 0) {
          const mk = markOf(mint);
          if (mk !== undefined && mk.rq > 0n) {
            let sf = 0n;
            for (let i = t.sellFlow.length - 1; i >= 0; i--) { const r = t.sellFlow[i]!; if (r.slot <= slot - p.burstWindow) break; sf += r.net; }
            if (Number(sf) >= p.burstPct * Number(mk.rq) && mult < 1 + p.trailArm) { if (sellAll(true)) continue; }
          }
        }
        if (o.tier === 'breadth') {
          if (sellAll(mult >= 1 + p.breadthTp)) continue;
          if (sellAll(mult <= 1 - p.breadthSl)) continue;
          if (sellAll(slot - o.firstFill >= p.breadthHold)) continue;
          if (sellAll(t.creatorSold > o.creatorSoldAtEntry)) continue;
          continue;
        }
        if (sellAll(mult <= 1 - p.stopLoss)) continue;
        if (p.creatorDumpFrac > 0 && Number(spent) / 1e9 >= p.creatorDumpMinSpent && t.creatorBought > 0n && t.creatorSold - o.creatorSoldAtEntry >= (t.creatorBought * BigInt(Math.round(p.creatorDumpFrac * 10_000))) / BPS) {
          if (sellAll(true)) continue;
        }
        if (p.reversalPct > 0) {
          const mk = markOf(mint);
          if (mk !== undefined && mk.rq > 0n) {
            const f5 = flowOver(t, slot, 5);
            if (f5 < 0n && Number(-f5) >= p.reversalPct * Number(mk.rq) && mult < 1 + p.trailArm) { if (sellAll(true)) continue; }
          }
        }
        // profit ladder (partial sells)
        const ladder: [number, number][] = [[p.tp1Gain, p.tp1Frac], [p.tp2Gain, p.tp2Frac], [p.tp3Gain, p.tp3Frac]];
        let partial = false;
        while (o.tpStage < ladder.length) {
          const [gain, frac] = ladder[o.tpStage]!;
          if (frac <= 0 || mult < 1 + gain) break;
          if (frac >= 1) { sellAll(true); partial = true; break; }
          const sellTokens = (pos.token_amount * BigInt(Math.round(frac * 10_000))) / BPS;
          if (sellTokens <= 0n || sellTokens >= pos.token_amount) { o.tpStage += 1; continue; }
          orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: p.sellSlippageBps >= 0 ? p.sellSlippageBps : p.slippageBps });
          partialPending.add(mint);
          o.tpStage += 1;
          partial = true;
          break;
        }
        if (partial) continue;
        if (mult >= 1 + p.trailArm && o.peakEquity > 0n && Number(eq.equity) <= Number(o.peakEquity) * (1 - p.trailDrop)) { if (sellAll(true)) continue; }
        if (p.timeStopSlots > 0 && slot - o.firstFill >= p.timeStopSlots && mult < 1 + p.timeStopMult) { if (sellAll(true)) continue; }
        if (sellAll(slot - o.firstFill >= p.maxHold)) continue;
        if (p.staleSlots > 0 && slot - t.lastTradeSlot >= p.staleSlots && mult < 1) { if (sellAll(true)) continue; }
      }

      let free = state.freeCashLamports() - txFee * BigInt(orders.length);
      let committed = state.committedPositionCount();
      const minBuy = sol(p.minBuy);
      let equityNow = state.cash;
      for (const [mint] of state.positions) { const e2 = equityOf(mint); if (e2 !== null) equityNow += e2.value; }
      const equitySol = Number(equityNow) / 1e9;
      const equityForStake = p.stakeEquityCap > 0 ? Math.min(equitySol, p.stakeEquityCap) : equitySol;
      const stakeCapSol = p.stakeEquityFrac > 0 ? Math.min(p.stakeAbsCap, Math.max(p.maxStake, p.stakeEquityFrac * equityForStake)) : p.maxStake;
      const maxStake = sol(stakeCapSol);
      const stakeCapFor = (mint: Pubkey, mult: number): bigint => {
        let capSol = stakeCapSol * mult;
        if (p.stakeRqFrac > 0) {
          const cv = state.curves.get(mint);
          if (cv !== undefined) capSol = Math.min(capSol, Math.max(0.3, p.stakeRqFrac * (Number(cv.real_quote_reserves) / 1e9)));
        }
        if (p.stakeBuyerCap > 0) {
          const bt = book.get(mint);
          if (bt !== undefined) capSol = Math.min(capSol, Math.max(0.3, p.stakeBuyerCap * bt.buyers.size));
        }
        return sol(capSol);
      };

      const tryBuy = (mint: Pubkey, amount: bigint): boolean => {
        if (orders.length >= replyCap) return false;
        if (amount < minBuy) return false;
        if (free < amount + txFee) return false;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.slippageBps });
        free -= amount + txFee;
        return true;
      };

      // ---- pyramid adds, most profitable first ----
      const addCandidates: { mint: Pubkey; mult: number }[] = [];
      for (const [mint] of state.positions) {
        const o = positions.get(mint);
        if (o === undefined) continue;
        if (o.tier === 'breadth' && !p.breadthUpgrade) continue;
        const eq = equityOf(mint);
        addCandidates.push({ mint, mult: eq === null || o.spent <= 0n ? 0 : Number(eq.equity) / Number(o.spent) });
      }
      addCandidates.sort((a, b) => b.mult - a.mult || (a.mint < b.mint ? -1 : 1));
      for (const { mint, mult } of addCandidates) {
        if (orders.length >= replyCap) break;
        const o = positions.get(mint)!;
        const t = book.get(mint);
        if (t === undefined || t.complete || exiting.has(mint) || partialPending.has(mint) || pendingSell(state, mint)) continue;
        const age = slot - t.born;
        if (age > p.addAgeMax) continue;
        const already = o.spent + pendingBuy(state, mint);
        const capStake = stakeCapFor(mint, o.stakeMult);
        if (already >= capStake) continue;
        const inProfit = mult >= 1 + p.addProfit;
        const earlyDown = p.addWhileDown && age <= p.addDownAge && mult >= 1 - p.stopLoss;
        if (!inProfit && !earlyDown) continue;
        if (flowOver(t, slot, p.addFlowWindow) < sol(p.addFlowMin)) continue;
        if (t.creatorSold > o.creatorSoldAtEntry && !inProfit) continue;
        let cap = state.maxBuyLamports(mint);
        if (p.useMarkCap) {
          const mk = markOf(mint);
          if (mk !== undefined) { const mc = (mk.rq * BigInt(state.hello.caps.max_order_bps_of_real_reserve)) / BPS; if (mc > cap) cap = mc; }
        }
        const room = capStake - already;
        const amount = room < cap ? room : cap;
        if (tryBuy(mint, amount) && o.tier === 'breadth') { o.tier = 'main'; tiers.set(mint, 'main'); }
      }

      // ---- new main entries, best signal first ----
      const creatorOk = (t: Tracked): boolean => {
        if (t.creatorBought <= 0n) return t.creatorSold === 0n;
        return Number(t.creatorSold) <= p.maxCreatorSoldFrac * Number(t.creatorBought);
      };
      interface Cand { mint: Pubkey; score: number; tier: 'main' | 'ride' }
      const cands: Cand[] = [];
      for (const [mint, t] of book) {
        if (t.complete || t.entered) continue;
        if (state.positions.has(mint) || pendingBuy(state, mint) > 0n) continue;
        const age = slot - t.born;
        if (skipOk && slot - t.lastTradeSlot > maxFlowWin + 1 && age > youngAge + 1) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rq = curve.real_quote_reserves;
        const priceNow = t.prices.length > 0 ? t.prices[t.prices.length - 1]!.price : t.price0;
        const up = t.price0 > 0 ? priceNow / t.price0 - 1 : 0;
        let score = -1;
        let candTier: 'main' | 'ride' = 'main';
        // launch
        if (age <= p.launchAge && t.trades >= p.launchTrades && t.buyers.size >= p.launchBuyers &&
            t.creatorBought >= sol(p.launchCreatorMin) && t.creatorBought <= sol(p.launchCreatorMax) &&
            rq >= sol(p.launchReserveMin) && rq <= sol(p.launchReserveMax) &&
            flowOver(t, slot, 5) >= sol(p.launchFlow5) && (p.launchUpMin < 0 || up >= p.launchUpMin) &&
            (p.launchUpMax < 0 || up <= p.launchUpMax) &&
            (p.launchMaxBuyShare < 0 || t.buyVol === 0n || Number(t.maxBuy) <= p.launchMaxBuyShare * Number(t.buyVol)) &&
            (p.launchMaxSellVol < 0 || t.sellVol <= sol(p.launchMaxSellVol)) &&
            (p.creatorPriorBestMin < 0 || t.creatorPriorBest >= p.creatorPriorBestMin || (p.creatorPriorAllowNew && t.creatorPriorLaunches === 0)) && creatorOk(t)) {
          score = Math.max(score, 1 + Number(flowOver(t, slot, 5)) / Math.max(1, Number(rq)));
        }
        // surge
        if (p.surgeOn && age >= p.surgeAgeMin && age <= p.surgeAgeMax && t.buyers.size >= p.surgeBuyers &&
            rq >= sol(p.surgeReserveMin) && rq <= sol(p.surgeReserveMax) && up >= p.surgeUpMin && creatorOk(t)) {
          const f = flowOver(t, slot, p.surgeWindow);
          const ago = priceAgo(t, slot, p.surgeWindow);
          const mom = ago > 0 ? priceNow / ago - 1 : 0;
          if (f >= sol(p.surgeFlowSol) && Number(f) >= p.surgeFlowPct * Number(rq) && mom >= p.surgeMom) {
            score = Math.max(score, 2 + Number(f) / Math.max(1, Number(rq)) + mom);
          }
        }
        // pullback
        if (p.pbOn && age <= p.pbAgeMax && rq >= sol(p.pbReserveMin) && t.price0 > 0 &&
            t.pricePeak / t.price0 - 1 >= p.pbPeakMin && creatorOk(t)) {
          const drop = t.pricePeak > 0 ? 1 - priceNow / t.pricePeak : 0;
          if (drop >= p.pbDropMin && drop <= p.pbDropMax && flowOver(t, slot, 3) >= sol(p.pbFlow3)) {
            score = Math.max(score, 1.5 + (t.pricePeak / t.price0 - 1) - drop);
          }
        }
        // reentry: a coin we already traded, dipped from its peak, flow back
        if (p.reenter && t.exits > 0 && age <= p.reAgeMax && slot - t.lastExitSlot >= p.reCooldown &&
            t.buyers.size >= p.reBuyers && rq >= sol(p.launchReserveMin) && creatorOk(t)) {
          const dip = t.pricePeak > 0 ? 1 - priceNow / t.pricePeak : 0;
          const ago5 = priceAgo(t, slot, 5);
          const mom5 = ago5 > 0 ? priceNow / ago5 - 1 : 0;
          if ((dip >= p.reDip || mom5 >= p.reMomMin) && flowOver(t, slot, 5) >= sol(p.reFlow5)) {
            score = Math.max(score, 1.8 + Number(flowOver(t, slot, 5)) / Math.max(1, Number(rq)));
          }
        }
        // ride: high-reserve coin still taking inflow, heading for completion
        if (p.rideOn && age <= p.rideAgeMax && rq >= sol(p.rideRqMin) && rq <= sol(p.rideRqMax) &&
            t.buyers.size >= p.rideBuyers && flowOver(t, slot, 5) >= sol(p.rideFlow5) && creatorOk(t)) {
          const rs = 2.2 + Number(flowOver(t, slot, 5)) / Math.max(1, Number(rq));
          if (rs > score) { score = rs; candTier = 'ride'; }
        }
        // flush: early bundle sold out, price dipped, organic flow returning
        if (p.flushOn && age <= p.flushAgeMax && rq >= sol(p.flushRqMin) &&
            t.earlyBuyers.size >= p.flushEarlyBuyers && t.earlyVol > 0n &&
            Number(t.earlySoldVol) >= p.flushSoldFrac * Number(t.earlyVol) && creatorOk(t)) {
          const dip = t.pricePeak > 0 ? 1 - priceNow / t.pricePeak : 0;
          if (dip >= p.flushDip && flowOver(t, slot, 3) >= sol(p.flushFlow3)) {
            score = Math.max(score, 2.1 + Number(flowOver(t, slot, 3)) / Math.max(1, Number(rq)));
          }
        }
        if (score >= 0) cands.push({ mint, score, tier: candTier });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const { mint, tier, score } of cands) {
        if (orders.length >= replyCap) break;
        if (committed >= maxOpen) {
          if (p.evictOn && score >= p.evictScoreMin) {
            let worst: Pubkey | null = null;
            let worstMult = Infinity;
            for (const [pm] of state.positions) {
              const po = positions.get(pm);
              if (po === undefined || po.tier === 'ride' || exiting.has(pm) || partialPending.has(pm)) continue;
              if (slot - po.firstFill < p.evictMinHold) continue;
              const e2 = equityOf(pm);
              const m2 = e2 === null || po.spent <= 0n ? 0 : Number(e2.equity) / Number(po.spent);
              if (m2 < p.evictMultMax && m2 < worstMult) { worstMult = m2; worst = pm; }
            }
            if (worst !== null) {
              const wp = state.positions.get(worst)!;
              orders.push({ side: 'sell', mint: worst, token_amount: wp.token_amount, max_slippage_bps: p.sellSlippageBps >= 0 ? p.sellSlippageBps : p.slippageBps });
              exiting.add(worst);
            }
          }
          break;
        }
        const t0 = book.get(mint)!;
        const isPrime = tier === 'main' && t0.buyVol > 0n && Number(t0.maxBuy) <= p.primeMaxBuyShare * Number(t0.buyVol) && t0.sellVol <= sol(p.primeSellVolMax) && slot - t0.born <= p.primeAgeMax;
        if (isPrime) primeMints.add(mint);
        let entryMult = isPrime ? p.primeMult : 1;
        if (t0.exits > 0) entryMult *= p.reStakeMult;
        if (tier === 'ride' && t0.buyVol > 0n && Number(t0.maxBuy) <= p.ridePrimeMbs * Number(t0.buyVol) && t0.buyers.size >= p.ridePrimeBuyers) entryMult *= p.ridePrimeMult;
        const cap = state.maxBuyLamports(mint);
        const capStake = stakeCapFor(mint, entryMult);
        const amount = capStake < cap ? capStake : cap;
        if (tryBuy(mint, amount)) {
          committed += 1;
          tiers.set(mint, tier);
          scoreMults.set(mint, entryMult);
          const t = book.get(mint)!;
          t.entered = true;
          t.creatorSoldAtEntry = t.creatorSold;
          if (!p.reenter) t.breadthDone = true;
        }
      }

      // ---- breadth tier (guardrail), one slot kept for main ----
      if (p.breadthOn) {
        let breadthCount = 0;
        for (const o of positions.values()) if (o.tier === 'breadth') breadthCount++;
        for (const [mint, t] of book) {
          if (orders.length >= replyCap) break;
          if (committed >= maxOpen - 1) break;
          if (breadthCount >= p.breadthMaxSlots) break;
          if (t.complete || t.breadthDone || t.entered) continue;
          if (state.positions.has(mint) || pendingBuy(state, mint) > 0n) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const age = slot - t.born;
          if (age > p.breadthAge) { t.breadthDone = true; continue; }
          if (age < p.breadthAgeMin) continue;
          const rq = curve.real_quote_reserves;
          if (rq < sol(p.breadthReserveMin) || rq > sol(p.breadthReserveMax)) continue;
          if (t.buyers.size < p.breadthBuyers || t.trades < 4) continue;
          if (t.creatorBought < sol(p.breadthCreatorMin) || t.creatorBought > sol(p.breadthCreatorMax)) continue;
          if (!creatorOk(t)) continue;
          if (flowOver(t, slot, 5) < sol(p.breadthFlow5)) continue;
          if (t.netCum < sol(p.breadthNetMin)) continue;
          const cap = state.maxBuyLamports(mint);
          const stake = sol(p.breadthStake);
          const amount = stake < cap ? stake : cap;
          if (tryBuy(mint, amount)) {
            committed += 1;
            breadthCount += 1;
            tiers.set(mint, 'breadth');
            t.breadthDone = true;
            t.creatorSoldAtEntry = t.creatorSold;
          }
        }
      }

      return orders;
    },
  };
}
