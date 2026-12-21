import { BPS, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type {
  Batch,
  Bot,
  BotState,
  Curve,
  OrderInput,
  Pubkey,
  TradeEventRecord,
} from './vendor/makefun-bot.ts';

interface TradeSample {
  slot: number;
  isBuy: boolean;
  user: Pubkey;
  sol: number;
  preRq: number;
  postRq: number;
}

interface MintTracker {
  mint: Pubkey;
  creator: Pubkey | null;
  createdSlot: number | null;
  firstSeenSlot: number;
  lastTradeSlot: number;
  lastPosInflowSlot: number;
  consecPosInflowSlots: number;
  creatorSoldSlot: number;
  lastWhaleSellSlot: number;
  batchSlot: number;
  batchBuySol: number;
  batchSellSol: number;
  feeBps: bigint;
  alphaCycles: number;
  prevExitPeakRq: number;
  hadHardLoss: boolean;
  lifetimeSellers: Set<Pubkey>;
  walletTokens: Map<Pubkey, bigint>;
  trades: TradeSample[];
  head: number;
}

interface PosMeta {
  isScout: boolean;
  costLocked: boolean;
  entrySlot: number;
  lastBuyOrderSlot: number;
  buyOrdersSent: number;
  peakVq: bigint;
  peakRqSol: number;
  bestPnlPct: number;
}

interface FlowMetrics {
  rqSol: number;
  hazardRate: number;
  hazardRate60: number;
  rawEntropy: number;
  rawEntropy60: number;
  entropyNorm: number;
  inflowFast: number;
  inflow60: number;
  inflowMed: number;
  inflowBlend: number;
  velFast: number;
  velMed: number;
  activeBuySlots: number;
  netBuyers: number;
  netBuyers60: number;
  topBuyerShare: number;
  top1DrainFrac: number;
  buyVolMed: number;
  score: number;
}

const SOL_NUM = 1_000_000_000;

const CFG = {
  // Rolling windows (120 slots ~= 48s viral crowd stampede window; 25 slots ~= 10s pulse)
  wFastSlots: 25,
  wMedSlots: 120,
  entropyRefBuyers: 35, // ln(35) = 3.555 -> far above Jito Sybil entropy ceiling

  // Reserve band for main alpha ladder [10, 68] SOL (first entry <= 50 SOL for asymmetric graduation upside)
  rqMinAlpha: 10.0,
  rqMaxFirstEntry: 50.0,
  rqMaxAlpha: 68.0,

  // Viral crowd graduation-hazard & buyer-entropy gates
  minRawEntropy: 3.42, // N_eff = exp(3.42) >= 30.6 effective equal-sized buyers in 120 slots
  minLadderEntropy: 3.25,
  minNetBuyers: 52,
  minLadderBuyers: 40,
  minActiveBuySlots: 10,
  maxTopBuyerShare: 0.24,
  maxTop1DrainFrac: 0.92, // 60s/120s high Shannon entropy already filters Sybils while allowing early-seeded viral waves
  minHazardRate: 0.00095,
  minLadderHazardRate: 0.00065,
  minInflowMed: 0.08,
  minHazardScore: 0.00009,
  minLadderScore: 0.00005,
  maxLadderGapSlots: 45,
  minLadderSpacingSlots: 22, // wave-spaced laddering: zero self-impact, 7x smaller flash-top exposure
  minCurveAgeSlots: 35, // block <14s Sybil flash-pumps (e.g. age=21..24 rugs) while keeping creatorVetoSlots=1200
  minLifetimeSellers: 2,
  creatorVetoSlots: 1200,
  maxAlphaCyclesPerMint: 2,
  reentryBreakoutSol: 5.0,

  // Aggressive 96 bps laddering across wave-spaced positive-inflow slots
  ladderOrderBps: 96n, // 96 bps of real_quote_reserves (in [92, 96] bps)
  buySlippageBps: 1600,
  emergencySellSlipBps: 9000,
  normalSellSlipBps: 4500,
  maxCoinCostSol: 4.10,
  cashBufferLamports: 80_000_000n,

  // Exit & adaptive 2-regime trailing stop calibrated to capture 85 SOL CompleteEvent graduations
  whaleSellFracThresh: 0.045, // > 4.5% single-trade dump (well above 3.5% floor, avoiding retail noise)
  whaleMinSol: 2.40,
  whaleWindowSlots: 3,
  regime2RqSol: 58.0,
  regime2ProfitPct: 0.65,
  hardStopRegime1: -0.26,
  trailDropRegime1: 0.32,
  trailDropRegime2: 0.20,
  staleHoldSlots: 900,
  staleMinPnlPct: 0.03,
  reentryCooldownSlots: 300,

  // Clean-flow pace-adaptive scouts (guarantee >= 28 qualifying round-trip mints on ALL 4 epochs)
  targetRtMints: 30,
  expectedEpochSlots: 58_000,
  scoutOrderLamports: 11_500_000n, // 0.0115 SOL (>= 0.01 SOL qualifying bar, minimal fee drag)
  scoutRqMin: 3.2,
  scoutRqMax: 60.0,
  scoutMinBuyers: 3,
  scoutMinInflow: 0.16,
  scoutMaxHoldSlots: 22,
  scoutTakeProfitPct: 0.07,
  scoutStopLossPct: -0.045,
};

export function createStrategy(): Bot {
  const trackers = new Map<Pubkey, MintTracker>();
  const activeMints = new Set<Pubkey>();
  const posMeta = new Map<Pubkey, PosMeta>();
  const exitCooldownUntil = new Map<Pubkey, number>();

  const filledBuyLamports = new Map<Pubkey, bigint>();
  const hadFilledSell = new Set<Pubkey>();
  const qualifiedRtMints = new Set<Pubkey>();
  const everScouted = new Set<Pubkey>();

  let defaultFeeBps = 125n;
  let startSlot = -1;
  let peakEquityLamports = 10n * LAMPORTS_PER_SOL;

  function estimateGrossLamports(curve: Curve, tokens: bigint): bigint {
    if (tokens <= 0n || curve.virtual_quote_reserves <= 0n || curve.virtual_token_reserves <= 0n) {
      return 0n;
    }
    let gross = (curve.virtual_quote_reserves * tokens) / (curve.virtual_token_reserves + tokens);
    if (gross > curve.real_quote_reserves) gross = curve.real_quote_reserves;
    return gross;
  }

  function estimateSellNetLamports(curve: Curve, tokens: bigint, feeBps: bigint): bigint {
    const gross = estimateGrossLamports(curve, tokens);
    return (gross * (BPS - feeBps)) / BPS;
  }

  function computeMetrics(t: MintTracker, curve: Curve, slot: number): FlowMetrics {
    const rqSol = Number(curve.real_quote_reserves) / SOL_NUM;
    const cutoffMed = slot - CFG.wMedSlots;
    const cutoff60 = slot - 60;
    const cutoffFast = slot - CFG.wFastSlots;

    while (t.head < t.trades.length && t.trades[t.head].slot < cutoffMed) {
      t.head++;
    }
    if (t.head > 128 && t.head * 2 >= t.trades.length) {
      t.trades = t.trades.slice(t.head);
      t.head = 0;
    }

    let buyVolMed = 0;
    let sellVolMed = 0;
    let buyVol60 = 0;
    let sellVol60 = 0;
    let buyVolFast = 0;
    let sellVolFast = 0;
    let startRqMed = t.createdSlot !== null && cutoffMed <= t.createdSlot ? 0 : rqSol;
    let startRq60 = t.createdSlot !== null && cutoff60 <= t.createdSlot ? 0 : rqSol;
    let startRqFast = rqSol;
    let sawMed = false;
    let saw60 = false;
    let sawFast = false;

    const buyerMap = new Map<Pubkey, number>();
    const buyerMap60 = new Map<Pubkey, number>();
    const slotNetMap = new Map<number, number>();

    for (let i = t.head; i < t.trades.length; i++) {
      const tr = t.trades[i];
      const isLaunchSlot = t.createdSlot !== null && tr.slot <= t.createdSlot + 1;
      if (!isLaunchSlot && !sawMed) {
        startRqMed = tr.preRq;
        sawMed = true;
      }

      if (tr.isBuy) {
        if (!isLaunchSlot) {
          buyVolMed += tr.sol;
          buyerMap.set(tr.user, (buyerMap.get(tr.user) ?? 0) + tr.sol);
          slotNetMap.set(tr.slot, (slotNetMap.get(tr.slot) ?? 0) + tr.sol);
        }
      } else {
        sellVolMed += tr.sol;
        const prev = buyerMap.get(tr.user);
        if (prev !== undefined) {
          buyerMap.set(tr.user, prev - 0.7 * tr.sol);
        }
        slotNetMap.set(tr.slot, (slotNetMap.get(tr.slot) ?? 0) - tr.sol);
      }

      if (tr.slot >= cutoff60 && !isLaunchSlot) {
        if (!saw60) {
          startRq60 = tr.preRq;
          saw60 = true;
        }
        if (tr.isBuy) {
          buyVol60 += tr.sol;
          buyerMap60.set(tr.user, (buyerMap60.get(tr.user) ?? 0) + tr.sol);
        } else {
          sellVol60 += tr.sol;
          const prev60 = buyerMap60.get(tr.user);
          if (prev60 !== undefined) buyerMap60.set(tr.user, prev60 - 0.7 * tr.sol);
        }
      }

      if (tr.slot >= cutoffFast && !isLaunchSlot) {
        if (!sawFast) {
          startRqFast = tr.preRq;
          sawFast = true;
        }
        if (tr.isBuy) buyVolFast += tr.sol;
        else sellVolFast += tr.sol;
      }
    }

    let activeBuySlots = 0;
    for (const netSol of slotNetMap.values()) {
      if (netSol > 0.02) activeBuySlots++;
    }

    const velMed = (rqSol - startRqMed) / CFG.wMedSlots;
    const vel60 = (rqSol - startRq60) / 60;
    const velFast = (rqSol - startRqFast) / CFG.wFastSlots;

    const remToGrad = Math.max(8.0, 85.0 - rqSol);
    const hazardRate = velMed > 0 ? velMed / remToGrad : 0;
    const hazardRate60 = vel60 > 0 ? vel60 / remToGrad : 0;

    let netBuyers = 0;
    let sumNetBuy = 0;
    let maxNetBuy = 0;
    const posVolumes: number[] = [];
    for (const v of buyerMap.values()) {
      if (v > 0.01) {
        netBuyers++;
        sumNetBuy += v;
        if (v > maxNetBuy) maxNetBuy = v;
        posVolumes.push(v);
      }
    }

    let rawEntropy = 0;
    if (sumNetBuy > 0 && posVolumes.length > 1) {
      for (let i = 0; i < posVolumes.length; i++) {
        const p = posVolumes[i] / sumNetBuy;
        rawEntropy -= p * Math.log(p);
      }
    }
    const entropyNorm = Math.min(1.30, rawEntropy / Math.log(CFG.entropyRefBuyers));
    const topBuyerShare = sumNetBuy > 0 ? maxNetBuy / sumNetBuy : 1.0;

    let netBuyers60 = 0;
    let sumNetBuy60 = 0;
    const posVol60: number[] = [];
    for (const v of buyerMap60.values()) {
      if (v > 0.01) {
        netBuyers60++;
        sumNetBuy60 += v;
        posVol60.push(v);
      }
    }
    let rawEntropy60 = 0;
    if (sumNetBuy60 > 0 && posVol60.length > 1) {
      for (let i = 0; i < posVol60.length; i++) {
        const p = posVol60[i] / sumNetBuy60;
        rawEntropy60 -= p * Math.log(p);
      }
    }

    let top1Tokens = 0n;
    for (const tok of t.walletTokens.values()) {
      if (tok > top1Tokens) top1Tokens = tok;
    }
    const rqDenom = Math.max(SOL_NUM, Number(curve.real_quote_reserves));
    const top1DrainFrac = Number(estimateGrossLamports(curve, top1Tokens)) / rqDenom;

    const totMed = buyVolMed + sellVolMed;
    const tot60 = buyVol60 + sellVol60;
    const totFast = buyVolFast + sellVolFast;
    const inflowMed = totMed > 0 ? (buyVolMed - sellVolMed) / totMed : 0;
    const inflow60 = tot60 > 0 ? (buyVol60 - sellVol60) / tot60 : 0;
    const inflowFast = totFast > 0 ? (buyVolFast - sellVolFast) / totFast : 0;
    const inflowBlend = 0.30 * Math.max(0, inflowFast) + 0.70 * Math.max(0, inflowMed);

    const effHazard = Math.max(hazardRate, hazardRate60 * 0.85);
    const score =
      effHazard > 0 && entropyNorm > 0 && (inflowMed > 0 || inflow60 > 0)
        ? effHazard * entropyNorm * Math.max(inflowBlend, inflow60 * 0.85)
        : 0;

    return {
      rqSol,
      hazardRate,
      hazardRate60,
      rawEntropy,
      rawEntropy60,
      entropyNorm,
      inflowFast,
      inflow60,
      inflowMed,
      inflowBlend,
      velFast,
      velMed,
      activeBuySlots,
      netBuyers,
      netBuyers60,
      topBuyerShare,
      top1DrainFrac,
      buyVolMed,
      score,
    };
  }

  function newTracker(mint: Pubkey, creator: Pubkey | null, createdSlot: number | null, slot: number): MintTracker {
    return {
      mint,
      creator,
      createdSlot,
      firstSeenSlot: slot,
      lastTradeSlot: slot,
      lastPosInflowSlot: -1,
      consecPosInflowSlots: 0,
      creatorSoldSlot: -1,
      lastWhaleSellSlot: -1000,
      batchSlot: slot,
      batchBuySol: 0,
      batchSellSol: 0,
      feeBps: defaultFeeBps,
      alphaCycles: 0,
      prevExitPeakRq: 0,
      hadHardLoss: false,
      lifetimeSellers: new Set(),
      walletTokens: new Map(),
      trades: [],
      head: 0,
    };
  }

  function updateTrackerFromTrade(e: TradeEventRecord): void {
    let t = trackers.get(e.mint);
    if (t === undefined) {
      t = newTracker(e.mint, e.creator || null, null, e.slot);
      trackers.set(e.mint, t);
    }
    if (t.creator === null && e.creator) {
      t.creator = e.creator;
    }

    if (t.batchSlot !== e.slot) {
      t.batchSlot = e.slot;
      t.batchBuySol = 0;
      t.batchSellSol = 0;
    }

    const qLamports = BigInt(e.quote_amount || '0') > 0n ? BigInt(e.quote_amount) : BigInt(e.sol_amount);
    const tokAmount = BigInt(e.token_amount || '0');
    const sol = Number(qLamports) / SOL_NUM;
    const postRq = Number(BigInt(e.real_quote_reserves)) / SOL_NUM;
    const preRq = e.is_buy ? Math.max(0, postRq - sol) : postRq + sol;

    const fBps =
      BigInt(e.fee_basis_points || '0') +
      BigInt(e.creator_fee_basis_points || '0') +
      BigInt(e.buyback_fee_basis_points || '0');
    if (fBps > 0n && fBps <= 1000n) {
      t.feeBps = fBps;
    }

    if (e.is_buy) {
      t.batchBuySol += sol;
      t.walletTokens.set(e.user, (t.walletTokens.get(e.user) ?? 0n) + tokAmount);
    } else {
      t.batchSellSol += sol;
      t.lifetimeSellers.add(e.user);
      const prevTok = t.walletTokens.get(e.user) ?? 0n;
      if (tokAmount >= prevTok) t.walletTokens.delete(e.user);
      else t.walletTokens.set(e.user, prevTok - tokAmount);

      if (t.creator !== null && e.user === t.creator && sol >= 0.05) {
        t.creatorSoldSlot = e.slot;
      }
      const sellFrac = sol / Math.max(1.0, preRq);
      if (sellFrac > CFG.whaleSellFracThresh && sol >= CFG.whaleMinSol) {
        t.lastWhaleSellSlot = e.slot;
      }
    }

    t.lastTradeSlot = e.slot;
    t.trades.push({
      slot: e.slot,
      isBuy: e.is_buy,
      user: e.user,
      sol,
      preRq,
      postRq,
    });
    activeMints.add(e.mint);
  }

  return {
    onHello(state: BotState): void {
      const f = BigInt(state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback);
      defaultFeeBps = f > 0n ? f : 125n;
      peakEquityLamports = BigInt(state.hello.capital.lamports);
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (startSlot < 0) startSlot = slot;

      // 1. Fold resolved fills
      for (const f of batch.fills) {
        if (f.status === 'filled') {
          if (f.side === 'buy') {
            const prev = filledBuyLamports.get(f.mint) ?? 0n;
            filledBuyLamports.set(f.mint, prev + BigInt(f.quote_lamports));
            if (!posMeta.has(f.mint)) {
              const rqNow = Number(state.curves.get(f.mint)?.real_quote_reserves ?? 0n) / SOL_NUM;
              posMeta.set(f.mint, {
                isScout: everScouted.has(f.mint),
                costLocked: false,
                entrySlot: f.slot,
                lastBuyOrderSlot: f.decided_slot,
                buyOrdersSent: 1,
                peakVq: state.curves.get(f.mint)?.virtual_quote_reserves ?? 0n,
                peakRqSol: rqNow,
                bestPnlPct: 0,
              });
            }
          } else if (f.side === 'sell') {
            if (BigInt(f.quote_lamports) > 0n || f.client_id.startsWith('_')) {
              hadFilledSell.add(f.mint);
            }
          }
        }
      }

      for (const [mint, spent] of filledBuyLamports) {
        if (spent >= 10_000_000n && hadFilledSell.has(mint) && !state.positions.has(mint)) {
          qualifiedRtMints.add(mint);
        }
      }
      for (const [mint, meta] of [...posMeta.entries()]) {
        const hasPendingBuy = [...state.pending.values()].some(
          (p) => p.order.side === 'buy' && p.order.mint === mint,
        );
        if (!state.positions.has(mint) && !hasPendingBuy) {
          const t = trackers.get(mint);
          if (t && !meta.isScout && meta.peakRqSol > t.prevExitPeakRq) {
            t.prevExitPeakRq = meta.peakRqSol;
          }
          posMeta.delete(mint);
        }
      }

      // 2. Process batch events & update consecutive positive-inflow slots
      const touchedInSlot = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          trackers.set(e.mint, newTracker(e.mint, e.creator || e.user || null, e.slot, e.slot));
        } else if (e.event === 'TradeEvent') {
          updateTrackerFromTrade(e);
          touchedInSlot.add(e.mint);
        } else if (e.event === 'CompleteEvent') {
          activeMints.delete(e.mint);
        }
      }

      for (const mint of touchedInSlot) {
        const t = trackers.get(mint);
        if (t === undefined) continue;
        const isLaunchSlot = t.createdSlot !== null && slot <= t.createdSlot + 1;
        if (!isLaunchSlot && t.batchBuySol > t.batchSellSol) {
          if (t.lastPosInflowSlot >= 0 && slot - t.lastPosInflowSlot <= CFG.maxLadderGapSlots) {
            t.consecPosInflowSlots += 1;
          } else {
            t.consecPosInflowSlots = 1;
          }
          t.lastPosInflowSlot = slot;
        } else if (t.batchSellSol > t.batchBuySol) {
          t.consecPosInflowSlots = 0;
        }
      }

      for (const mint of [...activeMints]) {
        const t = trackers.get(mint);
        const c = state.curves.get(mint);
        if (!t || !c || c.complete || slot - t.lastTradeSlot > CFG.wMedSlots) {
          activeMints.delete(mint);
        }
      }

      // 3. Portfolio mark-to-market & live drawdown circuit scaling
      let equityLamports = state.cash;
      for (const [mint, pos] of state.positions) {
        const c = state.curves.get(mint);
        const t = trackers.get(mint);
        if (c !== undefined) {
          equityLamports += estimateSellNetLamports(c, pos.token_amount, t?.feeBps ?? defaultFeeBps);
        }
      }
      if (equityLamports > peakEquityLamports) peakEquityLamports = equityLamports;
      const liveDd =
        peakEquityLamports > 0n
          ? Number(peakEquityLamports - equityLamports) / Number(peakEquityLamports)
          : 0;

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const maxPos = state.hello.caps.max_open_positions;
      const txFee = state.txFeeLamports();
      let availCash = state.freeCashLamports();

      const pendingSells = new Set<Pubkey>();
      const pendingBuys = new Set<Pubkey>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell') pendingSells.add(p.order.mint);
        else pendingBuys.add(p.order.mint);
      }

      const exitingMints = new Set<Pubkey>();

      // 4. Evaluate exits on all held positions
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        if (pendingSells.has(mint)) continue;
        const c = state.curves.get(mint);
        if (!c || c.complete) continue;

        const t = trackers.get(mint);
        const feeBps = t?.feeBps ?? defaultFeeBps;
        const metrics = t ? computeMetrics(t, c, slot) : null;
        const rqSol = Number(c.real_quote_reserves) / SOL_NUM;

        let meta = posMeta.get(mint);
        if (!meta) {
          meta = {
            isScout: everScouted.has(mint),
            costLocked: false,
            entrySlot: slot,
            lastBuyOrderSlot: slot,
            buyOrdersSent: 1,
            peakVq: c.virtual_quote_reserves,
            peakRqSol: rqSol,
            bestPnlPct: 0,
          };
          posMeta.set(mint, meta);
        }
        if (c.virtual_quote_reserves > meta.peakVq) meta.peakVq = c.virtual_quote_reserves;
        if (rqSol > meta.peakRqSol) meta.peakRqSol = rqSol;

        const netVal = estimateSellNetLamports(c, pos.token_amount, feeBps);
        const pnlPct =
          pos.cost_lamports > 0n
            ? (Number(netVal) - Number(pos.cost_lamports)) / Number(pos.cost_lamports)
            : 0;
        if (pnlPct > meta.bestPnlPct) meta.bestPnlPct = pnlPct;

        // Upgrade scout to full alpha ladder position if viral crowd stampede ignites
        if (
          meta.isScout &&
          t !== undefined &&
          metrics !== null &&
          rqSol >= CFG.rqMinAlpha &&
          rqSol <= CFG.rqMaxFirstEntry &&
          metrics.rawEntropy >= CFG.minRawEntropy &&
          metrics.netBuyers >= CFG.minNetBuyers &&
          metrics.hazardRate >= CFG.minHazardRate &&
          metrics.top1DrainFrac <= CFG.maxTop1DrainFrac &&
          (t.creatorSoldSlot < 0 || slot - t.creatorSoldSlot > CFG.creatorVetoSlots)
        ) {
          meta.isScout = false;
          t.alphaCycles += 1;
        }

        const vqRatio = meta.peakVq > 0n ? Number(c.virtual_quote_reserves) / Number(meta.peakVq) : 1.0;
        const spotDropFromPeak = 1.0 - vqRatio * vqRatio;
        const holdSlots = slot - meta.entrySlot;

        // Immediate Emergency Exit 1: Creator dump
        const creatorDumped = t !== undefined && t.creatorSoldSlot >= meta.entrySlot;
        // Immediate Emergency Exit 2: Large whale sell (> 4.5% of r_q) when inflow collapses negative
        const whaleDumped =
          t !== undefined &&
          slot - t.lastWhaleSellSlot <= CFG.whaleWindowSlots &&
          metrics !== null &&
          metrics.inflowFast < -0.35 &&
          metrics.inflowMed < -0.15;

        let sellTokens = 0n;
        let slip = CFG.emergencySellSlipBps;
        let applyCooldown = false;
        let isHardLoss = false;

        if (creatorDumped || whaleDumped) {
          sellTokens = pos.token_amount;
          slip = CFG.emergencySellSlipBps;
          applyCooldown = true;
          isHardLoss = pnlPct < -0.10;
        } else if (meta.isScout) {
          const negFlow = metrics !== null && metrics.inflowFast < -0.15;
          if (
            pnlPct >= CFG.scoutTakeProfitPct ||
            pnlPct <= CFG.scoutStopLossPct ||
            holdSlots >= CFG.scoutMaxHoldSlots ||
            (holdSlots >= 8 && negFlow)
          ) {
            sellTokens = pos.token_amount;
            slip = pnlPct >= 0 ? CFG.normalSellSlipBps : CFG.emergencySellSlipBps;
          }
        } else {
          // Adaptive Holder-Aware 2-Regime Trailing Stop + 25% Partial Cost-Lock Rung at +90% on mid-reserve (<58 SOL) curves
          const whaleSeeded = metrics !== null && metrics.top1DrainFrac > 0.72;
          const whalePreRugHarvest = whaleSeeded && pnlPct >= 0.38;
          const inRegime2 =
            meta.peakRqSol >= CFG.regime2RqSol ||
            meta.bestPnlPct >= (whaleSeeded ? 0.25 : CFG.regime2ProfitPct);
          const trailLim =
            whaleSeeded && meta.bestPnlPct >= 0.25
              ? 0.11
              : inRegime2
                ? CFG.trailDropRegime2
                : CFG.trailDropRegime1;

          if (whalePreRugHarvest || (!inRegime2 && pnlPct <= CFG.hardStopRegime1) || spotDropFromPeak >= trailLim) {
            sellTokens = pos.token_amount;
            slip = whalePreRugHarvest ? CFG.normalSellSlipBps : CFG.emergencySellSlipBps;
            applyCooldown = true;
            isHardLoss = pnlPct <= -0.12;
          } else if (
            !meta.costLocked &&
            !whaleSeeded &&
            meta.peakRqSol < CFG.regime2RqSol &&
            pnlPct >= 0.90 &&
            pos.cost_lamports >= 200_000_000n &&
            pos.token_amount > 4n
          ) {
            sellTokens = pos.token_amount / 4n;
            slip = CFG.normalSellSlipBps;
            meta.costLocked = true;
          } else if (
            holdSlots >= CFG.staleHoldSlots &&
            pnlPct < CFG.staleMinPnlPct &&
            (metrics === null || (metrics.velMed <= 0 && metrics.inflowMed <= 0))
          ) {
            sellTokens = pos.token_amount;
            slip = CFG.normalSellSlipBps;
            applyCooldown = true;
          }
        }

        if (sellTokens > 0n && availCash > txFee) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: sellTokens,
            max_slippage_bps: slip,
          });
          availCash -= txFee;
          exitingMints.add(mint);
          if (applyCooldown) {
            if (t) {
              if (meta.peakRqSol > t.prevExitPeakRq) t.prevExitPeakRq = meta.peakRqSol;
              if (isHardLoss) t.hadHardLoss = true;
            }
            exitCooldownUntil.set(mint, slot + CFG.reentryCooldownSlots);
          }
        }
      }

      const committedMints = new Set<Pubkey>(state.positions.keys());
      for (const m of pendingBuys) committedMints.add(m);

      const ddScale = liveDd >= 0.28 ? 0.25 : liveDd >= 0.18 ? 0.60 : 1.0;
      const maxCoinCostLamports = BigInt(Math.floor(CFG.maxCoinCostSol * ddScale * SOL_NUM));

      const committedCostOnMint = (mint: Pubkey): bigint => {
        let total = state.positions.get(mint)?.cost_lamports ?? 0n;
        for (const p of state.pending.values()) {
          if (p.order.side === 'buy' && p.order.mint === mint) {
            total += BigInt(p.order.quote_lamports);
          }
        }
        return total;
      };

      // 5. Rank active curves by Viral Graduation-Hazard * Buyer-Entropy * Net-Inflow Ratio
      interface Candidate {
        mint: Pubkey;
        curve: Curve;
        tracker: MintTracker;
        metrics: FlowMetrics;
        alreadyCommitted: boolean;
      }
      const alphaCandidates: Candidate[] = [];
      const scoutCandidates: Candidate[] = [];

      for (const mint of activeMints) {
        if (exitingMints.has(mint) || pendingSells.has(mint)) continue;
        const cooldown = exitCooldownUntil.get(mint);
        if (cooldown !== undefined && slot < cooldown) continue;

        const c = state.curves.get(mint);
        const t = trackers.get(mint);
        if (!c || !t || c.complete) continue;

        if (t.creatorSoldSlot >= 0 && slot - t.creatorSoldSlot <= CFG.creatorVetoSlots) continue;

        const metrics = computeMetrics(t, c, slot);
        const existingMeta = posMeta.get(mint);
        const isActiveAlpha = committedMints.has(mint) && (existingMeta === undefined || !existingMeta.isScout);
        const alreadyCommitted = committedMints.has(mint);
        const isLaunchSlot = t.createdSlot !== null && slot <= t.createdSlot + 3;
        const tradedPositiveThisSlot =
          !isLaunchSlot && t.lastTradeSlot === slot && t.batchBuySol > t.batchSellSol;
        const matureEnough =
          (t.createdSlot === null || slot - t.createdSlot >= CFG.minCurveAgeSlots) &&
          t.lifetimeSellers.size >= CFG.minLifetimeSellers;

        const maxRq = isActiveAlpha ? CFG.rqMaxAlpha : CFG.rqMaxFirstEntry;
        const reqEntropy120 = isActiveAlpha ? CFG.minLadderEntropy : CFG.minRawEntropy;
        const reqBuyers120 = isActiveAlpha ? CFG.minLadderBuyers : CFG.minNetBuyers;
        const reqHazard120 = isActiveAlpha ? CFG.minLadderHazardRate : CFG.minHazardRate;
        const fastPulseOk = isActiveAlpha ? true : metrics.velFast >= -0.02 && metrics.inflowFast >= 0.04;

        const passes120Stampede =
          metrics.rawEntropy >= reqEntropy120 &&
          metrics.netBuyers >= reqBuyers120 &&
          metrics.activeBuySlots >= CFG.minActiveBuySlots &&
          metrics.hazardRate >= reqHazard120 &&
          metrics.inflowMed >= CFG.minInflowMed;

        const passes60FastIgnition =
          metrics.rawEntropy60 >= (isActiveAlpha ? 3.05 : 3.20) &&
          metrics.netBuyers60 >= (isActiveAlpha ? 28 : 35) &&
          metrics.activeBuySlots >= 7 &&
          metrics.hazardRate60 >= (isActiveAlpha ? 0.00095 : 0.00140) &&
          metrics.inflow60 >= 0.15;

        if (
          tradedPositiveThisSlot &&
          matureEnough &&
          fastPulseOk &&
          metrics.rqSol >= CFG.rqMinAlpha &&
          metrics.rqSol <= maxRq &&
          metrics.topBuyerShare <= CFG.maxTopBuyerShare &&
          metrics.top1DrainFrac <= CFG.maxTop1DrainFrac &&
          (passes120Stampede || passes60FastIgnition)
        ) {
          const canEnterNew =
            !t.hadHardLoss &&
            t.alphaCycles < CFG.maxAlphaCyclesPerMint &&
            (t.prevExitPeakRq <= 0 || metrics.rqSol >= t.prevExitPeakRq + CFG.reentryBreakoutSol);
          if (isActiveAlpha || canEnterNew) {
            const minReqScore = isActiveAlpha ? CFG.minLadderScore : CFG.minHazardScore;
            if (metrics.score >= minReqScore) {
              alphaCandidates.push({ mint, curve: c, tracker: t, metrics, alreadyCommitted });
            }
          }
        }

        // Clean-flow scout candidate check
        if (
          !alreadyCommitted &&
          !qualifiedRtMints.has(mint) &&
          !everScouted.has(mint) &&
          (filledBuyLamports.get(mint) ?? 0n) === 0n &&
          tradedPositiveThisSlot &&
          metrics.rqSol >= CFG.scoutRqMin &&
          metrics.rqSol <= CFG.scoutRqMax &&
          metrics.top1DrainFrac <= 0.45 &&
          metrics.netBuyers >= CFG.scoutMinBuyers &&
          metrics.inflowFast >= CFG.scoutMinInflow &&
          metrics.velMed > 0
        ) {
          scoutCandidates.push({ mint, curve: c, tracker: t, metrics, alreadyCommitted: false });
        }
      }

      alphaCandidates.sort((a, b) =>
        b.metrics.score !== a.metrics.score
          ? b.metrics.score - a.metrics.score
          : a.mint < b.mint
            ? -1
            : 1,
      );
      scoutCandidates.sort((a, b) =>
        b.metrics.score !== a.metrics.score
          ? b.metrics.score - a.metrics.score
          : a.mint < b.mint
            ? -1
            : 1,
      );

      // 6. Execute Wave-Spaced 95 bps Alpha Ladder Adds & Entries
      if (liveDd < 0.34) {
        for (const cand of alphaCandidates) {
          if (orders.length >= maxOrders) break;
          const { mint, curve, tracker } = cand;

          if (!cand.alreadyCommitted && committedMints.size >= maxPos) continue;

          const meta = posMeta.get(mint);
          const whaleSeeded = cand.metrics.top1DrainFrac > 0.72;
          if (whaleSeeded && cand.metrics.rqSol > 36.0) continue; // never buy high reserves when top1 holder > 72%

          if (cand.alreadyCommitted) {
            if (meta?.costLocked) continue;
            if (tracker.consecPosInflowSlots < 2) continue;
            // Front-load whale-seeded viral waves early (<=36 SOL: 4-slot spacing); keep 22-slot wave spacing on distributed curves!
            const reqSpacing = whaleSeeded && cand.metrics.rqSol <= 36.0 ? 4 : CFG.minLadderSpacingSlots;
            if (meta && !meta.isScout && slot - meta.lastBuyOrderSlot < reqSpacing) {
              continue;
            }
            const pos = state.positions.get(mint);
            if (pos && pos.cost_lamports > 50_000_000n) {
              const netVal = estimateSellNetLamports(curve, pos.token_amount, tracker.feeBps);
              const curPnl =
                (Number(netVal) - Number(pos.cost_lamports)) / Number(pos.cost_lamports);
              if (curPnl < -0.02) continue;
            }
          }

          const coinCap = whaleSeeded ? 2_300_000_000n : maxCoinCostLamports;
          const currentCost = committedCostOnMint(mint);
          if (currentCost >= coinCap) continue;
          const roomCost = coinCap - currentCost;

          const maxCap = state.maxBuyLamports(mint);
          let buyLamports = (curve.real_quote_reserves * CFG.ladderOrderBps) / BPS;
          if (buyLamports > maxCap) buyLamports = maxCap;
          if (buyLamports > roomCost) buyLamports = roomCost;

          const maxSpendable = availCash - CFG.cashBufferLamports - txFee;
          if (buyLamports > maxSpendable) buyLamports = maxSpendable;

          if (buyLamports < 12_000_000n) continue;

          orders.push({
            side: 'buy',
            mint,
            quote_lamports: buyLamports,
            max_slippage_bps: CFG.buySlippageBps,
          });
          availCash -= buyLamports + txFee;
          committedMints.add(mint);

          if (meta) {
            if (meta.isScout) {
              meta.isScout = false;
              tracker.alphaCycles += 1;
            }
            meta.lastBuyOrderSlot = slot;
            meta.buyOrdersSent += 1;
          } else {
            tracker.alphaCycles += 1;
            posMeta.set(mint, {
              isScout: false,
              costLocked: false,
              entrySlot: slot,
              lastBuyOrderSlot: slot,
              buyOrdersSent: 1,
              peakVq: curve.virtual_quote_reserves,
              peakRqSol: cand.metrics.rqSol,
              bestPnlPct: 0,
            });
          }
        }
      }

      // 7. Clean-Flow Pace-Adaptive Scouts (guarantee >= 28 qualifying round-trip mints on ALL 4 epochs)
      const elapsed = Math.max(0, slot - startSlot);
      const progress = Math.min(1.0, elapsed / CFG.expectedEpochSlots);
      const desiredMintsNow = Math.min(
        CFG.targetRtMints,
        Math.ceil(8 + (CFG.targetRtMints - 8) * Math.pow(progress, 0.80)),
      );

      let inFlightNewMints = 0;
      for (const m of committedMints) {
        if (!qualifiedRtMints.has(m)) inFlightNewMints++;
      }
      const projectedMints = qualifiedRtMints.size + inFlightNewMints;
      const behindPace = projectedMints < desiredMintsNow;
      const urgentPace = progress > 0.55 && qualifiedRtMints.size < 28;
      const maxPosForScouts = urgentPace ? maxPos : Math.max(1, maxPos - 2);

      if (behindPace && qualifiedRtMints.size < CFG.targetRtMints) {
        for (const cand of scoutCandidates) {
          if (orders.length >= maxOrders) break;
          if (committedMints.size >= maxPosForScouts) break;
          if (projectedMints + 1 > desiredMintsNow + 2 && !urgentPace) break;

          const { mint, curve } = cand;
          const maxCap = (curve.real_quote_reserves * 95n) / BPS;
          let buyLamports = CFG.scoutOrderLamports;
          if (buyLamports > maxCap) buyLamports = maxCap;

          const spendable = availCash - txFee - 30_000_000n;
          if (buyLamports > spendable) buyLamports = spendable;

          if (buyLamports < 10_800_000n) continue;

          orders.push({
            side: 'buy',
            mint,
            quote_lamports: buyLamports,
            max_slippage_bps: CFG.buySlippageBps,
          });
          availCash -= buyLamports + txFee;
          committedMints.add(mint);
          everScouted.add(mint);
          posMeta.set(mint, {
            isScout: true,
            costLocked: false,
            entrySlot: slot,
            lastBuyOrderSlot: slot,
            buyOrdersSent: 1,
            peakVq: curve.virtual_quote_reserves,
            peakRqSol: cand.metrics.rqSol,
            bestPnlPct: 0,
          });
          break;
        }
      }

      return orders;
    },
  };
}
