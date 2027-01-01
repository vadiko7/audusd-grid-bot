import {
  FLAT_NOTIONAL_EPS,
  LOG_LIMIT,
  MARK_HISTORY_LIMIT,
  ORDER_NOTIONAL,
  RECENT_FILL_ELEVATED_MS,
  VELOCITY_SPIKE_PCT,
  VELOCITY_SPIKE_WINDOW_MS,
} from "./constants.ts";
import { AUDUSD } from "./markets.ts";
import { excursionImpulse, velocityPct } from "./impulse.ts";
import {
  adverseAgainstLong,
  adverseAgainstShort,
  baseQty,
  centerFromLevel,
  downLevel,
  inProximity,
  levelsFromAnchor,
  proximityPct,
  roundPrice,
  roundQty,
  sameRung,
  signedSize,
  stepsAway,
  upLevel,
} from "./math.ts";
import type {
  EngineAction,
  EngineConfig,
  EngineState,
  Fill,
  GridOrder,
  LiveAccount,
  LogLevel,
  OpenHold,
  OrderEvent,
  OrderRecord,
  Side,
  StepInput,
} from "./types.ts";

function pushLog(
  state: EngineState,
  level: LogLevel,
  message: string,
  extra?: Record<string, string | number | boolean>,
) {
  const tail = state.logs;
  if (level === "gate" || level === "info") {
    for (let i = tail.length - 1; i >= 0; i--) {
      const line = tail[i]!;
      if (line.level === level && line.message === message) return;
    }
  } else {
    let run = 0;
    for (let i = tail.length - 1; i >= 0 && run < 3; i--) {
      const line = tail[i]!;
      if (line.level !== level || line.message !== message) break;
      run++;
    }
    if (run >= 3) return;
  }
  state.logs = [...tail.slice(-(LOG_LIMIT - 1)), { ts: state.now, level, message, extra }];
}

export function createInitialState(config: Partial<EngineConfig> = {}): EngineState {
  const market = config.market ?? AUDUSD;
  const cfg: EngineConfig = {
    market,
    dynamicSpacing: false,
    armed: false,
    orderNotional: market.orderNotional,
    startingEquity: 0,
    ...config,
    market,
    dynamicSpacing: false,
  };
  if (!Number.isFinite(cfg.orderNotional) || cfg.orderNotional < 10) cfg.orderNotional = market.orderNotional;
  return {
    config: cfg,
    now: 0,
    mark: 0,
    prevMark: null,
    factor: market.defaultFactor,
    spacingPct: market.defaultSpacingPct,
    regime: "normal",
    pauseNewOpens: false,
    impulse: "none",
    impulseDeltaPct: 0,
    lastFillPrice: null,
    lastFillSide: null,
    lastFillAt: null,
    orders: [],
    position: { size: 0, entry: 0 },
    realizedPnl: 0,
    unrealizedPnl: 0,
    accountEquity: null,
    accountSource: cfg.startingEquity > 0 ? "sim" : "none",
    markHistory: [],
    logs: [],
    cycleMs: market.baseCycleMs,
    elevated: false,
    orderSeq: 1,
    pendingRegime: null,
    pendingRegimeCount: 0,
    lastAtrBarT: null,
    lastAppliedSpacingPct: market.defaultSpacingPct,
    fillsThisCycle: [],
    lastCleanReason: null,
    hourlyCandles: [],
    minuteCandle: null,
    atrPct: 0,
    actions: [],
    cancelledIds: [],
    impulseJustCooled: false,
    impulseCooledFrom: null,
    impulseStarted: false,
    impulseSwitched: false,
    impulseTurn: null,
    impulseLegOrigin: null,
    legGridFill: null,
    lastBunchPrice: null,
    impulseOrigin: null,
    impulseExtreme: null,
    campaignOrigin: null,
    campaignSide: null,
    campaignExtreme: null,
    campaignBunched: false,
    impulseAnchor: null,
    stallSince: null,
    stallHigh: null,
    stallLow: null,
    stallHeldExtreme: null,
    stallHeldMs: null,
    relief: null,
    plusPack: null,
    partialClip: null,
    foreignMargin: 0,
    portfolioUsedUsd: 0,
    buyTickets: 0,
    buyLots: [],
    bunchTickets: 0,
    cancelSentAt: {},
    unackedPosDelta: 0,
    highestLvl: null,
    holdIds: [],
    openHolds: [],
    orderLog: [],
    orderEvents: [],
    journalSeq: 1,
    upProbe: false,
    lastLegPct: 0,
    lastLegSide: "none",
    orderLeg: false,
    positionTracked: false,
  };
}

export function positionNotional(state: EngineState, mark = state.mark): number {
  return Math.abs(state.position.size * mark);
}

export function pendingNotional(state: EngineState): number {
  return state.orders.reduce((sum, o) => sum + o.notional, 0);
}

export function equity(state: EngineState, mark = state.mark): number {
  if (state.accountSource === "none") return 0;
  if (state.accountSource === "live" && state.accountEquity != null) {
    return state.accountEquity;
  }
  const unrealized =
    state.position.size === 0 ? 0 : (mark - state.position.entry) * state.position.size;
  return state.config.startingEquity + state.realizedPnl + unrealized;
}

export function remainingCapacity(state: EngineState, mark = state.mark): number {
  if (state.accountSource === "none") return 0;
  const lev = state.config.market.maxLeverage;
  const free = Math.max(0, equity(state, mark) - state.foreignMargin);
  return free * lev - positionNotional(state, mark) - pendingNotional(state);
}

export function isFlat(state: EngineState, mark = state.mark): boolean {
  return positionNotional(state, mark) < FLAT_NOTIONAL_EPS;
}

export function bias(state: EngineState): "short" | "long" | "flat" {
  if (isFlat(state)) return "flat";
  return state.position.size < 0 ? "short" : "long";
}

export function isAccumulate(state: EngineState): boolean {
  return state.config.market.strategy === "accumulate";
}

export function sleeveUsd(state: EngineState): number {
  const w = state.config.market.weight;
  if (w == null) return equity(state);
  return Math.max(0, equity(state) * w);
}

export function positionWeight(state: EngineState, mark = state.mark): number {
  const eq = equity(state, mark);
  if (!(eq > 0)) return 0;
  return positionNotional(state, mark) / eq;
}

export function isUnderweight(state: EngineState): boolean {
  const low = state.config.market.bandLow;
  if (low == null) return false;
  return positionWeight(state) <= low + 1e-12;
}

export function buyCapUsd(state: EngineState): number {
  const mult = state.config.market.buyCapEquityMult ?? 3;
  return Math.max(0, sleeveUsd(state) * mult);
}

export function pendingBuyNotional(state: EngineState): number {
  return state.orders
    .filter((o) => isMineOrder(o) && o.side === "buy")
    .reduce((sum, o) => sum + o.notional, 0);
}

export function buyUsedUsd(state: EngineState, mark = state.mark): number {
  const longN = state.position.size > 0 ? state.position.size * mark : 0;
  return longN + pendingBuyNotional(state);
}

export function underBuyCap(state: EngineState, extra = 0): boolean {
  return buyUsedUsd(state) + extra + 1e-9 < buyCapUsd(state);
}

/** Hard stop. One card may pass its own sleeve. The book may not pass this. */
export function underTotalCap(state: EngineState, extra = 0): boolean {
  return totalUsedUsd(state) + extra + 1e-9 < totalCapUsd(state);
}

function accumulateProxPct(state: EngineState): number {
  return Math.max(state.config.market.proximityMinPct, markProxPct(state));
}

function ratchetHighest(state: EngineState, price: number, why: string) {
  if (!(price > 0)) return;
  const px = roundPrice(price, state.config.market.priceDecimals);
  if (isUnderweight(state)) return;
  if (state.highestLvl != null && px <= state.highestLvl + 1e-12) return;
  const prev = state.highestLvl;
  state.highestLvl = px;
  pushLog(
    state,
    "info",
    `highest_lvl ${prev == null ? "set" : "ratchet"} ${prev == null ? "" : `${prev.toFixed(state.config.market.priceDecimals)} → `}${px.toFixed(state.config.market.priceDecimals)} (${why})`,
  );
}

/** Underweight: harvest line := mark so every reduce-only sell is 25%. ATH key stays in JSON. */
function applyUnderweightMark(state: EngineState) {
  if (!isAccumulate(state) || !isUnderweight(state) || !(state.mark > 0)) return;
  const px = roundPrice(state.mark, state.config.market.priceDecimals);
  if (state.highestLvl != null && Math.abs(state.highestLvl - px) <= 1e-12) return;
  const prev = state.highestLvl;
  state.highestLvl = px;
  pushLog(
    state,
    "info",
    `highest_lvl := mark ${px.toFixed(state.config.market.priceDecimals)} (underweight w=${(positionWeight(state) * 100).toFixed(1)}% ≤ ${(state.config.market.bandLow ?? 0) * 100}%${prev == null ? "" : `; was ${prev.toFixed(state.config.market.priceDecimals)}`})`,
  );
}

function sellTicketUsd(state: EngineState, price: number): number {
  const m = state.config.market;
  const ticket = state.config.orderNotional;
  const harvest = m.harvestSellFrac ?? 0.25;
  const reload = m.reloadSellFrac ?? 0.9;
  const hi = state.highestLvl;
  const frac = isUnderweight(state) || (hi != null && price + 1e-12 >= hi) ? harvest : reload;
  const floor = m.minQuoteNotional ?? 13;
  return Math.max(ticket * frac, floor);
}

function liftQtyToMins(state: EngineState, qty: number, price: number): number {
  const m = state.config.market;
  const step = 10 ** -m.sizeDecimals;
  const minBase = m.minBaseAmount ?? 0;
  const minQuote = m.minQuoteNotional ?? 0;
  let q = qty;
  if (minBase > 0 && q + 1e-12 < minBase) q = minBase;
  q = roundQty(q, m.sizeDecimals);
  let guard = 0;
  while (minQuote > 0 && q * price + 1e-9 < minQuote && guard++ < 50) {
    q = roundQty(q + step, m.sizeDecimals);
  }
  return q;
}

function meetsExchangeMins(state: EngineState, qty: number, price: number): boolean {
  const m = state.config.market;
  const minBase = m.minBaseAmount ?? 0;
  const minQuote = m.minQuoteNotional ?? 0;
  if (minBase > 0 && qty + 1e-12 < minBase) return false;
  if (minQuote > 0 && qty * price + 0.05 < minQuote) return false;
  return qty > 0;
}

function plusPnlSell(state: EngineState, price: number): boolean {
  const entry = state.position.entry;
  if (!(entry > 0) || isFlat(state)) return false;
  return price > entry;
}

/** Sell above a real buy. One buy under this price is enough. None under it, no sell. */
function buyUnder(state: EngineState, sellPrice: number): boolean {
  if (!(sellPrice > 0) || isFlat(state) || state.position.size <= 0) return false;
  const loggedBuys = state.orderLog.some((r) => r.status === "filled" && r.side === "buy" && r.qty > 0 && r.price > 0);
  const lots = (loggedBuys ? openBuyLots(state) : state.buyLots).filter((lot) => lot.qty > 1e-9);
  if (loggedBuys || state.buyLots.length) {
    return lots.some((lot) => lot.price < sellPrice - 1e-12);
  }
  if (plusPnlSell(state, sellPrice)) return true;
  return state.lastFillSide === "buy" && (state.lastFillPrice ?? 0) > 0 && state.lastFillPrice! < sellPrice - 1e-12;
}

function openBuyLots(state: EngineState): Array<{ price: number; qty: number }> {
  const rows = state.orderLog
    .filter((r) => r.status === "filled" && r.qty > 0 && r.price > 0)
    .sort((a, b) => (a.closedAt ?? a.placedAt) - (b.closedAt ?? b.placedAt));
  if (rows.length) {
    const lots: Array<{ price: number; qty: number }> = [];
    for (const row of rows) {
      if (row.side === "buy") {
        lots.push({ price: row.price, qty: row.qty });
        continue;
      }
      let left = row.qty;
      for (let i = 0; i < lots.length && left > 1e-9; i++) {
        if (!(lots[i]!.price < row.price - 1e-12)) continue;
        const take = Math.min(lots[i]!.qty, left);
        lots[i] = { price: lots[i]!.price, qty: lots[i]!.qty - take };
        left -= take;
      }
    }
    return lots.filter((lot) => lot.qty > 1e-9);
  }
  return state.buyLots.filter((lot) => lot.qty > 1e-9);
}

function applyBuyLot(state: EngineState, side: Side, price: number, qty: number) {
  if (!(qty > 0) || !(price > 0)) return;
  if (side === "buy") {
    state.buyLots = [...state.buyLots, { price, qty }];
    return;
  }
  let left = qty;
  const next: Array<{ price: number; qty: number }> = [];
  for (const lot of state.buyLots) {
    if (left <= 1e-9) {
      next.push(lot);
      continue;
    }
    const take = Math.min(lot.qty, left);
    left -= take;
    if (lot.qty - take > 1e-9) next.push({ price: lot.price, qty: lot.qty - take });
  }
  state.buyLots = next;
}

function setCenter(state: EngineState, price: number, at: number = state.now): void {
  state.lastFillPrice = price;
  state.lastFillAt = at;
}

/** A real ±1 fill. A bunch does not call this. */
function noteGridFill(state: EngineState, price: number, side: Side, at: number): void {
  setCenter(state, price, at);
  state.lastFillSide = side;
}

function fillAnchor(state: EngineState): number | null {
  if (state.lastFillPrice && state.lastFillPrice > 0) return state.lastFillPrice;
  return null;
}

function inferLastFill(state: EngineState, orders: GridOrder[]): number | null {
  const live = orders.filter((o) => !o.id.startsWith("pending:") && o.mine !== false);
  if (!live.length) return null;
  const m = state.config.market;
  const f = state.factor;
  const buys = live.filter((o) => o.side === "buy");
  const sells = live.filter((o) => o.side === "sell");
  if (buys.length >= 1 && sells.length >= 1) {
    const buy = buys.reduce((a, b) => (a.price > b.price ? a : b));
    const sell = sells.reduce((a, b) => (a.price < b.price ? a : b));
    const fromBuy = centerFromLevel(buy.price, "buy", m, f);
    const fromSell = centerFromLevel(sell.price, "sell", m, f);
    if (sameRung(fromBuy, fromSell, f) || Math.abs(fromBuy - fromSell) / Math.max(fromBuy, 1e-9) < 0.002) {
      return fromBuy;
    }
  }
  if (!(state.mark > 0)) return null;
  const nearest = [...live].sort((a, b) => Math.abs(a.price - state.mark) - Math.abs(b.price - state.mark))[0];
  const dist = stepsAway(state.mark, nearest.price, f);
  if (dist < 0.65) return nearest.price;
  if (Math.abs(dist - 1) < 0.45 || Math.abs(dist - (m.tpSteps ?? 1.1)) < 0.45) {
    return centerFromLevel(nearest.price, nearest.side, m, f);
  }
  return null;
}

function anchorPrice(state: EngineState): number {
  return fillAnchor(state) ?? state.mark;
}

export function validLevels(state: EngineState): { sell: number; buy: number } {
  return levelsFromAnchor(anchorPrice(state), state.config.market, state.factor);
}

function detectFills(state: EngineState): Fill[] {
  const { prevMark, mark, now, orders } = state;
  if (prevMark == null || mark <= 0) return [];
  const fills: Fill[] = [];
  for (const order of orders) {
    if (!isMineOrder(order)) continue;
    const crossedSell = order.side === "sell" && prevMark < order.price && mark >= order.price;
    const crossedBuy = order.side === "buy" && prevMark > order.price && mark <= order.price;
    if (crossedSell || crossedBuy) {
      fills.push({
        orderId: order.id,
        side: order.side,
        price: order.price,
        qty: order.qty,
        ts: now,
      });
    }
  }
  return fills;
}

function logFill(state: EngineState, fill: Fill): void {
  pushLog(state, "fill", `fill ${fill.side.toUpperCase()} ${fill.price.toFixed(5)} × ${fill.qty.toFixed(1)}`, {
    side: fill.side,
    price: fill.price,
    qty: fill.qty,
  });
}

function countInferredFill(state: EngineState, order: GridOrder): void {
  const fill: Fill = { orderId: order.id, side: order.side, price: order.price, qty: order.qty, ts: state.now };
  state.fillsThisCycle.push(fill);
  noteRealBuy(state, fill, isHoldOrder(order));
  applyBuyLot(state, order.side, order.price, order.qty);
}

function movedWith(side: Side, delta: number, eps: number): boolean {
  return (side === "sell" && delta < -eps) || (side === "buy" && delta > eps);
}

function applyFill(state: EngineState, fill: Fill) {
  const order = state.orders.find((o) => o.id === fill.orderId);
  if (order) closeOrderRecord(state, order, "filled", reducePnl(state, fill.side, fill.price, fill.qty));
  const signed = signedSize(fill.side, fill.qty);
  const pos = state.position;
  if (pos.size === 0 || Math.sign(pos.size) === Math.sign(signed)) {
    const newSize = pos.size + signed;
    const absOld = Math.abs(pos.size);
    const absAdd = Math.abs(signed);
    pos.entry = absOld + absAdd === 0 ? fill.price : (pos.entry * absOld + fill.price * absAdd) / (absOld + absAdd);
    pos.size = newSize;
  } else {
    const closeQty = Math.min(Math.abs(pos.size), fill.qty);
    const direction = Math.sign(pos.size);
    state.realizedPnl += (fill.price - pos.entry) * direction * closeQty;
    const leftover = Math.abs(pos.size) - closeQty;
    const residual = fill.qty - closeQty;
    if (leftover <= 1e-9 && residual <= 1e-9) {
      pos.size = 0;
      pos.entry = 0;
    } else if (leftover > 1e-9) {
      pos.size = direction * leftover;
    } else {
      pos.size = signedSize(fill.side, residual);
      pos.entry = fill.price;
    }
  }
  state.orders = state.orders.filter((o) => o.id !== fill.orderId);
  if (order && isHoldOrder(order)) forgetOpenHold(state, order);
  // A bunch is not a grid fill. The ±1 stays on the full levels from the cool.
  if (!order || (!isHoldOrder(order) && !order.partialHedge)) {
    noteGridFill(state, fill.price, fill.side, fill.ts);
    noteLegKeptFill(state, order, fill.side, fill.price);
  }
  if (isAccumulate(state)) ratchetHighest(state, fill.price, "fill");
  noteRealBuy(state, fill, order ? isHoldOrder(order) : false);
  applyBuyLot(state, fill.side, fill.price, fill.qty);
  logFill(state, fill);
}

function journalGhosts(state: EngineState, prev: GridOrder[]): GridOrder[] {
  const out: GridOrder[] = [];
  for (const rec of state.orderLog) {
    if (rec.status !== "open" || rec.symbol !== state.config.market.symbol) continue;
    if (!(rec.qty > 0) || !(rec.price > 0)) continue;
    const id = rec.exchangeId && rec.exchangeId.length > 0 ? rec.exchangeId : rec.id;
    const already = prev.some((o) => o.journalId === rec.id || o.id === id);
    if (already) continue;
    out.push({
      id,
      side: rec.side,
      price: rec.price,
      qty: rec.qty,
      notional: rec.notional,
      placedAt: rec.placedAt,
      mine: true,
      journalId: rec.id,
    });
  }
  return out;
}

function ensureJournalRows(state: EngineState) {
  const symbol = state.config.market.symbol;
  for (const order of state.orders) {
    if (order.id.startsWith("pending:")) continue;
    if (state.cancelSentAt[order.id] || state.cancelledIds.includes(order.id)) continue;
    const row = state.orderLog.find(
      (r) =>
        r.status === "open" &&
        r.symbol === symbol &&
        (r.exchangeId === order.id || (order.journalId != null && r.id === order.journalId)),
    );
    if (row && row.exchangeId !== order.id && !rowIsPlaceholder(row)) {
      if (!isMineOrder(order)) continue;
      rememberOrder(state, order, "on book", Boolean(order.reduceOnly));
      continue;
    }
    if (row) {
      order.journalId = row.id;
      order.mine = true;
      if (row.exchangeId !== order.id) {
        row.exchangeId = order.id;
        row.price = order.price;
        row.qty = order.qty;
        pushOrderEvent(state, row, "update");
      }
      continue;
    }
    if (!isMineOrder(order)) continue;
    rememberOrder(state, order, "on book", Boolean(order.reduceOnly));
  }
}

const goneWaiting = new WeakMap<EngineState, Array<GridOrder & { goneAt: number }>>();

function waitingOnRung(state: EngineState, side: Side, price: number): boolean {
  return (goneWaiting.get(state) ?? []).some((o) => o.side === side && sameRung(o.price, price, state.factor));
}
const bookThisPoll = new WeakMap<EngineState, GridOrder[]>();

function ingestLive(state: EngineState, live: LiveAccount) {
  state.foreignMargin = Number.isFinite(live.foreignMargin) ? Math.max(0, live.foreignMargin) : 0;
  const prev = state.orders;
  const cancelled = new Set(state.cancelledIds);
  const RETRY_MS = 2_000;
  const liveIds = new Set(live.orders.map((o) => o.id));
  for (const id of Object.keys(state.cancelSentAt)) {
    if (!liveIds.has(id)) delete state.cancelSentAt[id];
  }
  const stillCancelled = new Set<string>();
  for (const order of live.orders) {
    const sent = state.cancelSentAt[order.id] ?? 0;
    if (!sent && !cancelled.has(order.id)) continue;
    stillCancelled.add(order.id);
    if (sent && state.now - sent >= RETRY_MS) {
      emit(state, {
        type: "cancel",
        orderId: order.id,
        side: order.side,
        price: order.price,
        why: "still on book",
      });
    }
  }
  const liveOpen = live.orders.map((order) => {
    const rec = state.orderLog.find(
      (r) => r.status === "open" && r.symbol === state.config.market.symbol && r.exchangeId === order.id,
    );
    if (!rec) return order;
    return { ...order, mine: true, journalId: rec.id };
  });
  const nextIds = new Set(liveOpen.map((o) => o.id));
  const ghosts = journalGhosts(state, prev);
  const injected = new Set(ghosts.map((o) => o.id));
  const tracked = [...prev, ...ghosts];
  const prevSize = state.position.size;
  const nextSize = live.position.size;
  const posDelta = nextSize - prevSize;
  const firstLive = state.accountSource !== "live";
  const hadBaseline = state.positionTracked;
  if (firstLive && !hadBaseline && Math.abs(prevSize) < 1e-6) {
    state.unackedPosDelta = 0;
  } else {
    state.unackedPosDelta += posDelta;
  }
  state.positionTracked = true;
  notePartialShrink(state, prev, liveOpen, posDelta);
  const eps = 1e-6;
  const vanished = tracked.filter((order) => {
    if (!isMineOrder(order)) return false;
    if (nextIds.has(order.id)) return false;
    if (cancelled.has(order.id) || state.cancelSentAt[order.id]) return false;
    if (isHoldOrder(order)) {
      const posMoved = movedWith(order.side, posDelta, eps);
      return posMoved;
    }
    if (order.id.startsWith("pending:")) {
      const onBook = liveOpen.some((o) => o.side === order.side && sameRung(o.price, order.price, state.factor));
      if (onBook) return false;
      const posMoved = movedWith(order.side, posDelta, eps);
      const expired = state.now - order.placedAt > PENDING_MS;
      if (posMoved) return true;
      if (expired && injected.has(order.id)) return true;
      return false;
    }
    return true;
  });
  const dirOf = (o: GridOrder) => (o.side === "buy" ? 1 : -1);
  let budget = state.unackedPosDelta;
  const filledIds = new Set<string>();
  const waiting = (goneWaiting.get(state) ?? []).filter((o) => !nextIds.has(o.id) && state.now - o.goneAt < 15_000);
  const pool = [...waiting, ...vanished.filter((o) => !waiting.some((w) => w.id === o.id))];
  const noteMissing = (order: GridOrder, how: string) => {
    if (!injected.has(order.id)) return;
    const px = order.price.toFixed(state.config.market.priceDecimals);
    pushLog(state, "fill", `missing fill ${order.side.toUpperCase()} ${px} — ${how}`);
  };
  while (pool.length) {
    const cand = pool
      .filter((o) => !filledIds.has(o.id) && budget * dirOf(o) > eps && Math.abs(budget) >= o.qty * 0.85)
      .sort((a, b) => Math.abs(Math.abs(budget) - a.qty) - Math.abs(Math.abs(budget) - b.qty))[0];
    if (!cand) break;
    filledIds.add(cand.id);
    budget -= dirOf(cand) * cand.qty;
    if (isHoldOrder(cand)) forgetOpenHold(state, cand);
    closeOrderRecord(state, cand, "filled", reducePnl(state, cand.side, cand.price, cand.qty));
    noteMissing(cand, `left the book, position ${prevSize} → ${nextSize}`);
    countInferredFill(state, cand);
  }
  if (state.fillsThisCycle.length) {
    const moved = Math.abs(nextSize - prevSize);
    const gridFills = state.fillsThisCycle.filter((f) => {
      const src = tracked.find((o) => o.id === f.orderId);
      if (src && (isHoldOrder(src) || src.partialHedge)) return false;
      const rec = state.orderLog.find((r) => r.exchangeId === f.orderId || r.id === f.orderId);
      if (rec?.why === "partial opposite") return false;
      return !rec || !/impulse-cool bunch|impulse-switch bunch|restore unreached|recuperate|one lvl bunch|cap-relief|spacing sum bunch|sum crossed bunch/.test(rec.why);
    });
    if (gridFills.length) {
      const latest = gridFills.reduce((a, b) =>
        Math.abs(a.qty - moved) <= Math.abs(b.qty - moved) ? a : b,
      );
      noteGridFill(state, latest.price, latest.side, latest.ts);
      const src = tracked.find((o) => o.id === latest.orderId);
      noteLegKeptFill(state, src, latest.side, latest.price);
      if (isAccumulate(state)) ratchetHighest(state, latest.price, "fill");
    }
    for (const fill of state.fillsThisCycle) {
      logFill(state, fill);
    }
  }
  state.unackedPosDelta = Math.abs(budget) < 0.05 ? 0 : budget;

  const keepGone: Array<GridOrder & { goneAt: number }> = [];
  for (const order of pool) {
    if (filledIds.has(order.id)) continue;
    const goneAt = "goneAt" in order && typeof order.goneAt === "number" ? order.goneAt : state.now;
    if (state.now - goneAt < 15_000) {
      if (goneAt === state.now) closeOrderRecord(state, order, "canceled");
      keepGone.push({ ...order, goneAt });
      continue;
    }
    closeOrderRecord(state, order, "canceled");
    const tag = injected.has(order.id) ? "missing from book" : "order gone";
    pushLog(
      state,
      "info",
      `${tag} ${order.side.toUpperCase()} ${order.price.toFixed(5)} — not a fill (pos ${prevSize.toFixed(1)} → ${nextSize.toFixed(1)})`,
    );
  }
  goneWaiting.set(state, keepGone);

  const pending = prev.filter((o) => o.id.startsWith("pending:") && !cancelled.has(o.id) && !filledIds.has(o.id));
  const stillPending = pending.filter((p) => {
    if (liveOpen.some((o) => o.side === p.side && sameRung(o.price, p.price, state.factor))) return false;
    if (state.now - p.placedAt > PENDING_MS) {
      closeOrderRecord(state, p, "canceled");
      pushLog(state, "warn", `pending ${p.side.toUpperCase()} ${p.price.toFixed(5)} expired — will re-place`);
      return false;
    }
    return true;
  });

  const wasNone = state.accountSource !== "live";
  state.accountSource = "live";
  state.accountEquity = live.equity;
  state.position = { ...live.position };
  state.realizedPnl = live.realizedPnl;
  state.unrealizedPnl = live.unrealizedPnl;
  const merged = dedupRungs(state, [...liveOpen, ...stillPending]);
  state.orders = applyHoldFlags(state, prev, merged);
  bookThisPoll.set(
    state,
    state.orders.filter((o) => !o.id.startsWith("pending:")),
  );
  state.cancelledIds = [...stillCancelled];
  reopenMissingHolds(state);
  if (!state.lastFillPrice) {
    const inferred = inferLastFill(state, state.orders);
    if (inferred) {
      setCenter(state, inferred);
      pushLog(
        state,
        "info",
        `lastFill inferred ${inferred.toFixed(state.config.market.priceDecimals)} from bot tickets`,
      );
    }
  }
  if (wasNone) {
    pushLog(state, "info", `live account ${live.accountIndex} · equity $${live.equity.toFixed(2)}`);
  }
  ensureJournalRows(state);
}

function dedupRungs(state: EngineState, orders: GridOrder[]): GridOrder[] {
  const keep: GridOrder[] = [];
  const drop: GridOrder[] = [];
  for (const o of orders) {
    const i = keep.findIndex((k) => k.side === o.side && sameRung(k.price, o.price, state.factor));
    if (i < 0) {
      keep.push(o);
      continue;
    }
    const cur = keep[i]!;
    if (cur.id.startsWith("pending:") && !o.id.startsWith("pending:")) {
      drop.push(cur);
      keep[i] = o;
      continue;
    }
    if (o.id.startsWith("pending:")) {
      drop.push(o);
      continue;
    }
    const curMine = isMineOrder(cur);
    const oMine = isMineOrder(o);
    if (!curMine && !oMine) {
      keep.push(o);
      continue;
    }
    if (oMine && !curMine) {
      drop.push(o);
      continue;
    }
    if (curMine && !oMine) {
      drop.push(cur);
      keep[i] = o;
      continue;
    }
    if (o.qty > cur.qty + 1e-12) {
      drop.push(cur);
      keep[i] = o;
    } else {
      drop.push(o);
    }
  }
  for (const o of drop) {
    if (o.id.startsWith("pending:")) {
      suppressPendingPlace(state, o);
      continue;
    }
    if (!isMineOrder(o)) continue;
    dropOrder(state, o, "keep 2 — same rung");
  }
  const dropped = new Set(drop.map((o) => o.id));
  return keep.filter((o) => !dropped.has(o.id));
}

function applyHoldFlags(state: EngineState, prev: GridOrder[], next: GridOrder[]): GridOrder[] {
  const byId = new Map(prev.filter(isHoldOrder).map((o) => [o.id, o]));
  const pendingHolds = prev.filter((o) => isHoldOrder(o) && o.id.startsWith("pending:"));
  const remembered = new Set(state.holdIds);
  const out = next.map((raw) => {
    const carried = carryJournal(state, prev, raw);
    const prevProbe = prev.find(
      (p) => p.impulseProbe && p.side === carried.side && (p.id === carried.id || sameRung(p.price, carried.price, state.factor)),
    );
    const prevHedge = prev.find(
      (p) => p.partialHedge && p.side === carried.side && (p.id === carried.id || sameRung(p.price, carried.price, state.factor)),
    );
    const hedgeRec = carried.journalId
      ? state.orderLog.find((r) => r.id === carried.journalId && r.why === "partial opposite")
      : undefined;
    const o = prevProbe || prevHedge || hedgeRec ? { ...carried, impulseProbe: prevProbe ? true : undefined, partialHedge: Boolean(prevHedge || hedgeRec) || undefined, mine: true } : carried;
    if (o.partialHedge && state.partialClip && prevHedge && state.partialClip.hedgeId === prevHedge.id) {
      state.partialClip.hedgeId = o.id;
    }
    if (byId.has(o.id) || remembered.has(o.id)) return { ...o, holdUntilFill: true, mine: true };
    if (pendingHolds.some((p) => p.side === o.side && sameRung(p.price, o.price, state.factor))) {
      return { ...o, holdUntilFill: true, mine: true };
    }
    if (state.openHolds.some((t) => t.side === o.side && sameRung(t.price, o.price, state.factor))) {
      return { ...o, holdUntilFill: true, mine: true };
    }
    return o;
  });
  state.holdIds = [...new Set(out.filter(isHoldOrder).map((o) => o.id).filter((id) => !id.startsWith("pending:")))];
  for (const o of out) {
    if (isHoldOrder(o)) rememberOpenHold(state, o);
  }
  return out;
}

function emit(state: EngineState, action: EngineAction) {
  state.actions = [...state.actions, action];
  if (action.type === "cancel") state.cancelSentAt[action.orderId] = state.now;
  if (action.type === "cancel_all") {
    for (const o of state.orders) {
      if (isMineOrder(o)) state.cancelSentAt[o.id] = state.now;
    }
  }
}

function markProxPct(state: EngineState): number {
  return proximityPct(state.spacingPct, state.config.market);
}

const PENDING_MS = 45_000;

/** Full levels the leg actually cleared. 3.67 → 3. The fraction is not a bunch. */
function levelsPassed(origin: number, extreme: number, factor: number): number {
  if (!(origin > 0) || !(extreme > 0) || !(factor > 1)) return 0;
  const steps = stepsAway(origin, extreme, factor);
  return Math.floor(steps + 0.02);
}

function legPrice(origin: number, levels: number, up: boolean, factor: number, decimals: number): number {
  const steps = Math.max(0, levels);
  const scaled = up ? origin * factor ** steps : origin / factor ** steps;
  return roundPrice(scaled, decimals);
}

function oldHalfOnBook(state: EngineState, target: number, side: Side): boolean {
  const book = bookThisPoll.get(state) ?? [];
  return book.some(
    (o) =>
      o.side === side &&
      isMineOrder(o) &&
      !isHoldOrder(o) &&
      !isPlusPackOrder(state, o) &&
      stepsAway(o.price, target, state.factor) <= 1.05,
  );
}

function hasNear(state: EngineState, target: number, side?: Side, opts?: { rungOnly?: boolean; bunch?: boolean }): boolean {
  const prox = isAccumulate(state) ? accumulateProxPct(state) : 0;
  const bunch = Boolean(opts?.bunch);
  return state.orders.some((o) => {
    if (side && o.side !== side) return false;
    // The same price always blocks, bunch or ±1.
    if (sameRung(o.price, target, state.factor)) return true;
    // Farther than that, only the same group counts. A bunch does not block a ±1 one level away.
    if (isHoldOrder(o) !== bunch) return false;
    if (!bunch && !isMineOrder(o)) return false;
    if (opts?.rungOnly) return false;
    if (stepsAway(o.price, target, state.factor) <= 1.05) return true;
    if (bunch) return false;
    return isAccumulate(state) && inProximity(o.price, target, prox);
  });
}

type GateFail = { reason: string; extra?: Record<string, string | number | boolean> };
type PlaceOpts = {
  qty?: number;
  reduceOnly?: boolean;
  allowImpulse?: boolean;
  allowExtra?: boolean;
  holdUntilFill?: boolean;
  /** Only the same rung blocks. A plus-pack ladder sits one level apart, inside proximity. */
  rungOnly?: boolean;
  /** Buy spend for the cap check. Defaults to one ticket. */
  notionalUsd?: number;
  /** Cool bunch may sit on the rung of an older fill. */
  ignoreJustFilled?: boolean;
  /** Cap-full dump clip: reduce-only even when the sell is below entry. */
  allowUnderwater?: boolean;
  /** Close the market plus-pack above its buy, even if the blended entry is still higher. */
  closePlus?: boolean;
  /** Limit at the mark. The plus-pack buy is supposed to be there. */
  atMark?: boolean;
  /** Asset sleeve is full. Still allowed while account equity ×3 has room. */
  escapeCap?: boolean;
  /** The filled piece of a partial ±1, placed at the last full level. */
  partialClip?: boolean;
  /** Up-impulse probe. Not an old bunch for the cool to absorb. */
  impulseProbe?: boolean;
  /** Cool bunch, or a far unreached bunch put back beside it. */
  allowStackedHold?: boolean;
};

function gateCandidate(state: EngineState, side: Side, target: number, opts: PlaceOpts = {}): GateFail | null {
  if (waitingOnRung(state, side, target)) {
    return { reason: `waiting to see if the ${side} at this level filled` };
  }
  if (!state.config.armed) return { reason: "disarmed" };
  if (state.accountSource === "none") return { reason: "no live account" };
  if (state.pauseNewOpens) {
    return { reason: "pause_new_opens (extreme regime)", extra: { regime: state.regime } };
  }
  if (state.mark <= 0) return { reason: "no mark" };

  const acc = isAccumulate(state);
  const ticket = state.config.orderNotional;

  if (acc && side === "sell" && !opts.partialClip) {
    if (isFlat(state) || state.position.size <= 0) return { reason: "flat — no sells (no shorts)" };
    const loggedBuys = state.orderLog.some((r) => r.status === "filled" && r.side === "buy" && r.qty > 0 && r.price > 0);
    const lots = (loggedBuys ? openBuyLots(state) : state.buyLots).filter((lot) => lot.qty > 1e-9);
    const lotAbove = lots.some(
      (lot) => lot.price > target - 1e-12 && stepsAway(lot.price, target, state.factor) <= 1.05,
    );
    const closingPack =
      opts.closePlus === true &&
      state.plusPack != null &&
      state.plusPack.bought &&
      target > state.plusPack.buyPrice &&
      !lotAbove;
    if (!buyUnder(state, target) && !opts.allowUnderwater && !closingPack) {
      return { reason: `no buy under ${target.toFixed(state.config.market.priceDecimals)} — will not sell` };
    }
  }

  if (acc && side === "buy") {
    if (state.position.size < -1e-9) return { reason: "no shorts — will not buy into a short" };
    const spend = opts.notionalUsd != null && opts.notionalUsd > 0 ? opts.notionalUsd : ticket;
    const room = totalCapUsd(state) - totalUsedUsd(state);
    if (room + 1e-9 < spend) {
      return {
        reason: `total ×${state.config.market.buyCapEquityMult ?? 4.5} capital ${totalUsedUsd(state).toFixed(0)} ≥ ${totalCapUsd(state).toFixed(0)}`,
        extra: { totalUsed: totalUsedUsd(state), totalCap: totalCapUsd(state) },
      };
    }
  }

  const remaining = remainingCapacity(state);
  if (!opts.partialClip && !acc && side === "buy" && remaining < ticket) {
    return {
      reason: `remaining ${remaining.toFixed(0)} < ${ticket}`,
      extra: { remaining },
    };
  }
  if (!opts.partialClip && !acc && remaining < ticket) {
    return {
      reason: `remaining ${remaining.toFixed(0)} < ${ticket}`,
      extra: { remaining },
    };
  }

  if (hasNear(state, target, side, { rungOnly: Boolean(opts.rungOnly || opts.holdUntilFill), bunch: Boolean(opts.holdUntilFill) }) && !opts.partialClip) {
    return { reason: `proximity to existing @ ${target.toFixed(5)}`, extra: { target } };
  }
  if (!opts.holdUntilFill && !opts.partialClip && oldHalfOnBook(state, target, side)) {
    return { reason: `old half within distance @ ${target.toFixed(5)}`, extra: { target } };
  }

  if (state.impulse !== "none" && !opts.allowImpulse && !opts.partialClip) {
    if (acc) {
      if (side === "buy" && !(state.impulse === "sell" && underTotalCap(state))) {
        return {
          reason: `impulse ${state.impulse} — no new buys (Δ ${state.impulseDeltaPct.toFixed(3)}%)`,
          extra: { delta: state.impulseDeltaPct, impulse: state.impulse },
        };
      }
    } else {
      return {
        reason: `impulse ${state.impulse} — freeze new limits until cool (Δ ${state.impulseDeltaPct.toFixed(3)}%)`,
        extra: { delta: state.impulseDeltaPct, impulse: state.impulse },
      };
    }
  }

  if (!opts.ignoreJustFilled && !opts.partialClip && state.lastFillPrice && sameRung(target, state.lastFillPrice, state.factor)) {
    return { reason: `just-filled level ${target.toFixed(5)}` };
  }

  // A hold is still the bot's order. allowExtra does not make a second one legal.
  // A cool or switch may put an unreached bunch back beside the new one.
  if (!opts.allowStackedHold && !opts.partialClip) {
    const sameSide = state.orders.filter(
      (o) => isMineOrder(o) && o.side === side && !isHoldOrder(o) && !isPlusPackOrder(state, o) && !o.partialHedge,
    ).length;
    if (sameSide >= 1) {
      return { reason: `already have a ${side} (max 1 per side)` };
    }
  }

  if (isFlat(state) && side !== entrySide(state)) {
    return { reason: `flat — skip opposite (${state.config.market.prefer}-preferring)` };
  }

  if (!opts.holdUntilFill && !opts.atMark && !opts.partialClip) {
    if (side === "sell" && target <= state.mark) {
      return { reason: `marketable sell ${target.toFixed(5)} at or under the mark` };
    }
    if (side === "buy" && target >= state.mark) {
      return { reason: `marketable buy ${target.toFixed(5)} at or over the mark` };
    }
  }

  return null;
}

function expectedFillPnl(state: EngineState, side: Side, price: number, qty: number): {
  pnl: number;
  kind: "reduce" | "add" | "open";
  note: string;
} {
  const pos = state.position.size;
  const entry = state.position.entry;
  if (Math.abs(pos) < 1e-9 || entry <= 0 || isFlat(state)) {
    return { pnl: 0, kind: "open", note: `open ${side} from flat` };
  }
  const reducing = closesPosition(state, side);
  if (reducing) {
    const pnl = closePnl(state, side, price, qty);
    const sign = pnl >= 0 ? "+" : "";
    return {
      pnl,
      kind: "reduce",
      note: `if filled REDUCE PnL ${sign}$${pnl.toFixed(2)} vs entry ${entry.toFixed(state.config.market.priceDecimals)}`,
    };
  }
  const improves = pos < 0 ? price > entry : price < entry;
  return {
    pnl: 0,
    kind: "add",
    note: improves
      ? `if filled ADD ${pos < 0 ? "short above" : "long below"} entry (better avg)`
      : `if filled ADD ${pos < 0 ? "short below" : "long above"} entry (worse avg)`,
  };
}

function entrySide(state: EngineState): Side {
  return state.config.market.prefer === "long" ? "buy" : "sell";
}

function isTpSide(state: EngineState, side: Side): boolean {
  return side === otherSide(entrySide(state));
}

function impulseMovePct(state: EngineState): number {
  const origin = state.campaignOrigin ?? state.impulseOrigin;
  const extreme = state.impulseExtreme ?? state.campaignExtreme ?? (state.impulse !== "none" ? state.mark : 0);
  if (origin && origin > 0 && extreme && extreme > 0) {
    return Math.abs((extreme - origin) / origin) * 100;
  }
  return Math.abs(state.impulseDeltaPct) || 0;
}

function trimOrderLog(rows: OrderRecord[]): OrderRecord[] {
  return rows;
}

function pushOrderEvent(state: EngineState, rec: OrderRecord, event: OrderEvent["event"]) {
  state.orderEvents = [...state.orderEvents, { ...rec, event }];
}

function rowIsPlaceholder(rec: OrderRecord): boolean {
  return !rec.exchangeId || rec.exchangeId.startsWith("pending:");
}

function rememberOrder(state: EngineState, order: GridOrder, why: string, reduceOnly: boolean) {
  const price = order.price;
  const symbol = state.config.market.symbol;
  const byExchange = state.orderLog.find(
    (r) => r.status === "open" && r.symbol === symbol && r.exchangeId === order.id,
  );
  const placeholder = byExchange
    ? undefined
    : [...state.orderLog].reverse().find(
        (r) =>
          r.status === "open" &&
          r.symbol === symbol &&
          r.side === order.side &&
          sameRung(r.price, price, state.factor) &&
          rowIsPlaceholder(r),
      );
  const existing = byExchange ?? placeholder;
  if (existing) {
    order.journalId = existing.id;
    existing.exchangeId = order.id;
    existing.price = price;
    existing.qty = order.qty;
    existing.notional = order.notional;
    existing.why = why;
    pushOrderEvent(state, existing, "update");
    return;
  }
  const pctLive = Number(impulseMovePct(state).toFixed(3));
  const useLeg = state.orderLeg && state.lastLegSide !== "none";
  const pct = useLeg ? state.lastLegPct : state.impulse !== "none" ? pctLive : 0;
  const impulse = useLeg ? state.lastLegSide : state.impulse !== "none" ? state.impulse : "none";
  const rec: OrderRecord = {
    id: `${state.config.market.symbol}-${state.now}-${state.journalSeq++}`,
    exchangeId: order.id,
    symbol: state.config.market.symbol,
    side: order.side,
    price,
    qty: order.qty,
    notional: order.notional,
    reduceOnly,
    why,
    impulse,
    impulsePct: pct,
    impulsePctAtPlace: pct,
    placedAt: state.now,
    mark: state.mark,
    status: "open",
    closedAt: null,
    closePx: null,
    pnl: null,
  };
  order.journalId = rec.id;
  state.orderLog = trimOrderLog([...state.orderLog, rec]);
  pushOrderEvent(state, rec, "place");
}

function openOnRung(
  state: EngineState,
  side: Side,
  price: number,
  ok: (row: OrderRecord) => boolean,
): OrderRecord | undefined {
  const symbol = state.config.market.symbol;
  return [...state.orderLog]
    .reverse()
    .find(
      (r) =>
        r.status === "open" &&
        r.symbol === symbol &&
        r.side === side &&
        sameRung(r.price, price, state.factor) &&
        ok(r),
    );
}

function orderRecordOf(state: EngineState, order: GridOrder): OrderRecord | undefined {
  if (order.journalId) {
    const hit = state.orderLog.find((r) => r.id === order.journalId && r.status === "open");
    if (hit) return hit;
  }
  return openOnRung(state, order.side, order.price, (r) => rowIsPlaceholder(r) || r.exchangeId === order.id);
}

function reducePnl(state: EngineState, side: Side, price: number, qty: number): number | null {
  const pos = state.position;
  if (Math.abs(pos.size) < 1e-9 || !(pos.entry > 0)) return null;
  if (!closesPosition(state, side)) return null;
  return Number(closePnl(state, side, price, qty).toFixed(2));
}

function closeOrderRecord(
  state: EngineState,
  order: GridOrder,
  status: "filled" | "canceled",
  pnl?: number | null,
  quiet?: boolean,
) {
  const rec = orderRecordOf(state, order);
  if (!rec) return;
  rec.status = status;
  rec.closedAt = state.now;
  rec.closePx = order.price;
  rec.exchangeId = order.id;
  if (rec.impulse !== "none" && rec.impulse === (state.orderLeg ? state.lastLegSide : state.impulse)) {
    const pct = state.orderLeg ? state.lastLegPct : impulseMovePct(state);
    rec.impulsePct = Number(Math.max(rec.impulsePct, pct).toFixed(3));
  }
  if (status === "filled") rec.pnl = pnl ?? null;
  // The other half of a ±1 is pulled because its pair filled. That cancel is expected.
  // Drop the row so the history only keeps cancels that were not a fill's other half.
  if (status === "canceled" && quiet) {
    state.orderLog = state.orderLog.filter((r) => r.id !== rec.id);
    pushOrderEvent(state, rec, "drop");
    return;
  }
  pushOrderEvent(state, rec, status);
}

function noteImpulsePct(state: EngineState, force: boolean) {
  const pct = Number(impulseMovePct(state).toFixed(3));
  if (!(pct > 0) || (state.impulse !== "buy" && state.impulse !== "sell")) return;
  for (const rec of state.orderLog) {
    if (rec.status !== "open" || rec.impulse !== state.impulse) continue;
    if (pct + 1e-9 < rec.impulsePct) continue;
    if (!force && pct < rec.impulsePct + 0.05) continue;
    rec.impulsePct = pct;
    pushOrderEvent(state, rec, "update");
  }
}

function openJournalFor(state: EngineState, order: GridOrder): OrderRecord | undefined {
  const symbol = state.config.market.symbol;
  const byEx = state.orderLog.find(
    (r) => r.status === "open" && r.symbol === symbol && r.exchangeId === order.id,
  );
  if (byEx) return byEx;
  return openOnRung(state, order.side, order.price, (r) => rowIsPlaceholder(r));
}

function carryJournal(state: EngineState, prev: GridOrder[], order: GridOrder): GridOrder {
  if (order.journalId) return order;
  const hit = prev.find(
    (p) => p.journalId && p.side === order.side && (p.id === order.id || sameRung(p.price, order.price, state.factor)),
  );
  if (hit?.journalId) {
    const rec = state.orderLog.find((r) => r.id === hit.journalId && r.status === "open");
    if (rec && rec.exchangeId !== order.id) {
      rec.exchangeId = order.id;
      pushOrderEvent(state, rec, "update");
    }
    return { ...order, journalId: hit.journalId };
  }
  const rec = openJournalFor(state, order);
  if (!rec) return order;
  if (rec.exchangeId !== order.id) {
    rec.exchangeId = order.id;
    pushOrderEvent(state, rec, "update");
  }
  return { ...order, journalId: rec.id };
}

/** Resume the same order rows after a restart. Does not emit events for rows already on disk. */
export function restoreOrderLog(state: EngineState, records: OrderRecord[]): number {
  const symbol = state.config.market.symbol;
  const mine = records.filter(
    (r) => r && r.symbol === symbol && r.id && (r.side === "buy" || r.side === "sell"),
  );
  const open = mine.filter((r) => r.status === "open");
  const closed = mine.filter((r) => r.status !== "open");
  state.orderLog = trimOrderLog([...closed, ...open]).map((r) => ({ ...r }));
  let seq = state.journalSeq;
  const prefix = `${symbol}-`;
  for (const rec of mine) {
    if (!rec.id.startsWith(prefix)) continue;
    const n = Number(rec.id.slice(rec.id.lastIndexOf("-") + 1));
    if (Number.isFinite(n) && n >= seq) seq = n + 1;
  }
  state.journalSeq = seq;
  return state.orderLog.length;
}

function placeLimit(state: EngineState, side: Side, target: number, why: string, opts: PlaceOpts = {}): boolean {
  const m = state.config.market;
  const price = roundPrice(target, m.priceDecimals);
  if (
    why !== "spacing sum bunch" &&
    why !== "sum crossed bunch" &&
    !/impulse-cool|impulse-switch|restore unreached|recuperate|one lvl bunch|cap-relief/.test(why) &&
    why !== "partial opposite" &&
    sumInsideBunch(state, side, price, opts)
  ) {
    return true;
  }
  const freshBunch =
    opts.holdUntilFill === true &&
    /impulse-cool bunch|impulse-switch bunch|restore unreached|cap-relief|one lvl bunch|recuperate|spacing sum bunch|sum crossed bunch/.test(why);
  if (isAccumulate(state) && !freshBunch && !opts.escapeCap && !opts.partialClip && fillAnchor(state)) {
    const allowed = accumulateTargets(state);
    const onTarget = allowed.some((t) => t.side === side && sameRung(t.price, price, state.factor));
    if (!onTarget) {
      pushLog(
        state,
        "gate",
        `gate ${side.toUpperCase()} ${price.toFixed(m.priceDecimals)} — not in allowed set (${allowed.map((t) => `${t.side[0]}${t.price.toFixed(m.priceDecimals)}`).join(" ") || "none"})`,
      );
      return false;
    }
  }
  const fail = gateCandidate(state, side, price, opts);
  if (fail) {
    if (fail.reason !== "disarmed" && fail.reason !== "no live account") {
      pushLog(state, "gate", `gate ${side.toUpperCase()} ${price.toFixed(m.priceDecimals)} — ${fail.reason}`, fail.extra);
    }
    return false;
  }
  let qty = opts.qty ?? baseQty(state.mark, state.config.orderNotional, m.sizeDecimals);
  let reduceOnly = Boolean(opts.reduceOnly);
  if (opts.partialClip) {
    qty = roundQty(opts.qty ?? qty, m.sizeDecimals);
    if (isAccumulate(state) && side === "sell") reduceOnly = true;
  } else if (isAccumulate(state) && side === "sell") {
    const usd = sellTicketUsd(state, price);
    qty = opts.qty ?? baseQty(price, usd, m.sizeDecimals);
    reduceOnly = true;
  }
  if (isTpSide(state, side)) {
    reduceOnly = true;
    const maxClose = Math.abs(state.position.size);
    if (maxClose <= 1e-12) {
      pushLog(state, "gate", `gate ${side.toUpperCase()} ${price.toFixed(m.priceDecimals)} — TP reduce-only, no position`);
      return false;
    }
    qty = roundQty(Math.min(qty, maxClose), m.sizeDecimals);
    if (qty <= 0) return false;
  }
  if (!opts.partialClip) qty = liftQtyToMins(state, qty, price);
  if (isAccumulate(state) && side === "sell") {
    const maxClose = Math.abs(state.position.size);
    if (qty > maxClose + 1e-12) {
      pushLog(
        state,
        "gate",
        `gate SELL ${price.toFixed(m.priceDecimals)} — pos ${maxClose.toFixed(m.sizeDecimals)} below Lighter min`,
      );
      return false;
    }
  }
  if (!meetsExchangeMins(state, qty, price)) {
    pushLog(
      state,
      "gate",
      `gate ${side.toUpperCase()} ${price.toFixed(m.priceDecimals)} × ${qty.toFixed(m.sizeDecimals)} — below Lighter min (base ${m.minBaseAmount ?? 0} / quote $${m.minQuoteNotional ?? 0})`,
    );
    return false;
  }
  const order: GridOrder = {
    id: state.accountSource === "live" ? `pending:${state.orderSeq++}` : `o-${state.orderSeq++}`,
    side,
    price,
    qty,
    notional: qty * price,
    placedAt: state.now,
    mine: true,
    holdUntilFill: opts.holdUntilFill || undefined,
    impulseProbe: opts.impulseProbe || undefined,
    partialHedge: opts.partialClip || undefined,
  };
  state.orders = [...state.orders, order];
  if (opts.holdUntilFill) {
    state.holdIds = [...new Set([...state.holdIds, order.id])];
    rememberOpenHold(state, order, reduceOnly);
  }
  rememberOrder(state, order, why, reduceOnly);
  emit(state, { type: "place", side, price, qty, why, reduceOnly: reduceOnly || undefined });
  const expect = expectedFillPnl(state, side, price, qty);
  const px = price.toFixed(m.priceDecimals);
  const q = qty.toFixed(m.sizeDecimals);
  pushLog(state, "place", `place ${side.toUpperCase()} ${px} × ${q} (${why}) · ${expect.note}`, {
    side,
    price,
    qty,
    why,
    expectPnl: Number(expect.pnl.toFixed(2)),
    expectKind: expect.kind,
  });
  return true;
}

function isHoldOrder(order: GridOrder): boolean {
  return order.holdUntilFill === true;
}

function holdTicket(state: EngineState, side: Side, price: number): OpenHold | undefined {
  return state.openHolds.find((t) => t.side === side && sameRung(t.price, price, state.factor));
}

function liveHold(state: EngineState, side: Side, price: number): GridOrder | undefined {
  return state.orders.find(
    (o) => isMineOrder(o) && isHoldOrder(o) && o.side === side && sameRung(o.price, price, state.factor),
  );
}

function bunchPlace(qty: number, reduceOnly: boolean): PlaceOpts {
  return {
    qty,
    reduceOnly,
    allowExtra: true,
    allowImpulse: true,
    holdUntilFill: true,
    ignoreJustFilled: true,
    allowStackedHold: true,
  };
}

function rememberOpenHold(state: EngineState, order: GridOrder, reduceOnly?: boolean): OpenHold {
  const price = roundPrice(order.price, state.config.market.priceDecimals);
  const hit = holdTicket(state, order.side, price);
  if (hit) {
    hit.qty = order.qty;
    hit.price = price;
    hit.parked = false;
    if (reduceOnly) hit.reduceOnly = true;
    return hit;
  }
  const ticket: OpenHold = {
    side: order.side,
    price,
    qty: order.qty,
    reduceOnly: reduceOnly || undefined,
    triedAt: 0,
  };
  state.openHolds = [...state.openHolds, ticket];
  return ticket;
}

function emitCancel(state: EngineState, order: GridOrder, why: string) {
  if (order.id.startsWith("pending:")) return;
  const sent = state.cancelSentAt[order.id] ?? 0;
  if (sent && state.now - sent < 20_000) return;
  if (!state.cancelledIds.includes(order.id)) state.cancelledIds.push(order.id);
  emit(state, { type: "cancel", orderId: order.id, side: order.side, price: order.price, why });
}

function chaseParked(state: EngineState) {
  if (state.impulse === "none") return;
  for (const order of [...state.orders]) {
    if (!isHoldOrder(order)) continue;
    const ticket = holdTicket(state, order.side, order.price);
    if (!ticket?.parked) continue;
    if (legKeepsBunch(state, order.side) || shouldLeaveBunch(state, order.side, order.price)) {
      ticket.parked = false;
      continue;
    }
    state.orders = state.orders.filter((o) => o.id !== order.id);
    emitCancel(state, order, "parked bunch still on book");
    closeOrderRecord(state, order, "canceled");
  }
}

function forgetOpenHold(state: EngineState, order: GridOrder) {
  state.openHolds = state.openHolds.filter(
    (t) => !(t.side === order.side && sameRung(t.price, order.price, state.factor)),
  );
  state.holdIds = state.holdIds.filter((id) => id !== order.id);
}

function keepLiveHoldIds(state: EngineState): void {
  const live = new Set(state.orders.map((o) => o.id));
  state.holdIds = state.holdIds.filter((id) => live.has(id));
}

function upLegOpen(state: EngineState): boolean {
  if (!isAccumulate(state) || !(state.mark > 0)) return false;
  if (state.impulse === "buy") return true;
  if (state.campaignSide !== "buy" || !(state.campaignExtreme != null && state.campaignExtreme > 0)) return false;
  const retrace = ((state.campaignExtreme - state.mark) / state.campaignExtreme) * 100;
  return retrace + 1e-9 < state.spacingPct;
}

/** One bot order per side. A hot up leg keeps the order nearest the mark, not the old ±1. */
function keepOnePerSide(state: EngineState) {
  if (!isAccumulate(state) || !(state.mark > 0)) return;
  const levels = fillAnchor(state) ? validLevels(state) : null;
  const anchor = fillAnchor(state);
  const followMark =
    state.impulse !== "none" ||
    upLegOpen(state) ||
    (anchor != null && state.mark > anchor && stepsAway(anchor, state.mark, state.factor) > 2);
  const score = (order: GridOrder, target: number) => {
    const probe = order.impulseProbe && legKeepsBunch(state, order.side);
    if (probe) return -1;
    if (followMark || !(target > 0)) return Math.abs(order.price - state.mark);
    return Math.abs(order.price - target);
  };
  const drop: GridOrder[] = [];
  for (const side of ["buy", "sell"] as const) {
    const mine = state.orders.filter((o) => isMineOrder(o) && o.side === side);
    const rest = mine.filter((o) => !isHoldOrder(o) && !isPlusPackOrder(state, o) && !o.partialHedge);
    // A bunch does not count as the ±1, and a ±1 does not cancel a bunch.
    if (rest.length <= 1) continue;
    const target = levels ? (side === "buy" ? levels.buy : levels.sell) : 0;
    const ranked = rest.slice().sort((a, b) => {
      const d = score(a, target) - score(b, target);
      if (Math.abs(d) > 1e-9) return d;
      return b.placedAt - a.placedAt;
    });
    const best = ranked[0]!;
    for (const order of rest) {
      if (order.id !== best.id) drop.push(order);
    }
  }
  if (drop.length === 0) return;
  const ids = new Set(drop.map((o) => o.id));
  for (const order of drop) {
    suppressPendingPlace(state, order);
    dropOrder(state, order, "keep 2 — one order per side");
  }
  state.orders = state.orders.filter((o) => !ids.has(o.id));
  keepLiveHoldIds(state);
  state.openHolds = state.openHolds.filter(
    (t) => t.parked || state.orders.some((o) => o.side === t.side && sameRung(o.price, t.price, state.factor)),
  );
}

function reopenMissingHolds(state: EngineState) {
  if (!state.config.armed || state.accountSource !== "live" || state.openHolds.length === 0) return;
  for (const ticket of state.openHolds) {
    const resting = state.orders.some((o) => o.side === ticket.side && sameRung(o.price, ticket.price, state.factor));
    if (resting || ticket.parked) continue;
    if (state.now - (ticket.triedAt ?? 0) < 20_000) continue;
    ticket.triedAt = state.now;
    const placed = placeLimit(state, ticket.side, ticket.price, "reopen impulse until fill", {
      qty: ticket.qty,
      reduceOnly: ticket.reduceOnly,
      allowExtra: true,
      allowImpulse: true,
      holdUntilFill: true,
      allowStackedHold: true,
      ignoreJustFilled: true,
    });
    if (!placed) {
      state.openHolds = state.openHolds.filter((t) => t !== ticket);
    }
  }
}

function isMineOrder(order: GridOrder): boolean {
  return order.mine !== false;
}

function cancelBotLeftovers(state: EngineState, reason: string) {
  cancelAll(state, reason);
  state.orders = state.orders.filter((o) => !isMineOrder(o) || isHoldOrder(o));
  keepLiveHoldIds(state);
}

function cancelAll(state: EngineState, reason: string) {
  const force = /disarm|flatten/i.test(reason);
  const mine = state.orders.filter((o) => isMineOrder(o) && (force || !isHoldOrder(o)));
  if (mine.length === 0) {
    state.lastCleanReason = reason;
    return;
  }
  const n = mine.length;
  for (const o of mine) dropOrder(state, o, reason);
  state.lastCleanReason = reason;
  pushLog(state, "clean", `clean ${n} bot limit(s) on ${state.config.market.symbol} — ${reason} (foreign orders left)`);
}

function dropOrder(state: EngineState, order: GridOrder, why: string) {
  if (!isMineOrder(order)) return;
  const releaseHold = /disarm|flatten|proximity|left the mark|keep 2|slide|cool replace|switch replace|extra|sum|wrong side/i.test(why);
  if (isHoldOrder(order) && !releaseHold) {
    pushLog(state, "info", `hold ${order.side.toUpperCase()} ${order.price.toFixed(state.config.market.priceDecimals)} — leave until fill (${why})`);
    return;
  }
  if (isHoldOrder(order) || releaseHold) forgetOpenHold(state, order);
  if (state.cancelledIds.includes(order.id)) return;
  state.cancelledIds.push(order.id);
  emit(state, {
    type: "cancel",
    orderId: order.id,
    side: order.side,
    price: order.price,
    why,
  });
  const m = state.config.market;
  pushLog(
    state,
    "clean",
    `clean ${order.side.toUpperCase()} ${order.price.toFixed(m.priceDecimals)} — ${why}`,
  );
  closeOrderRecord(state, order, "canceled", null, why === "±1 leftover — other side filled");
}

/** Cancel this order and take it off the book. */
function takeOff(state: EngineState, order: GridOrder, why: string): void {
  dropOrder(state, order, why);
  state.orders = state.orders.filter((o) => o.id !== order.id);
}

function accumulateTargets(state: EngineState): { side: Side; price: number }[] {
  if (!fillAnchor(state)) return [];
  const levels = validLevels(state);
  const out: { side: Side; price: number }[] = [];
  // A running up-leg does not add a buy. The end of a switch may put the missing buy back.
  if (state.impulse !== "buy" || state.orderLeg) out.push({ side: "buy", price: levels.buy });
  if (!isFlat(state) && state.position.size > 0) {
    out.push({ side: "sell", price: levels.sell });
  }
  return out;
}

function suppressPendingPlace(state: EngineState, order: GridOrder) {
  if (!order.id.startsWith("pending:")) return;
  state.actions = state.actions.filter((a) => {
    if (a.type !== "place") return true;
    return !(a.side === order.side && sameRung(a.price, order.price, state.factor));
  });
}

/**
 * Idle accumulate books. Keep the ±1 around last fill, impulse probes, and one
 * hold about one rung off that level. Every other bot order is a stale ladder
 * (the old tighter grid that could not be pulled in time) and is cancelled.
 * Manuals are not mine.
 */
function cleanCrowded(state: EngineState) {
  const prox = accumulateProxPct(state);
  const targets = accumulateTargets(state);
  const kept: GridOrder[] = state.orders.filter((o) => !isMineOrder(o));
  for (const side of ["buy", "sell"] as const) {
    const target = targets.find((t) => t.side === side)?.price ?? 0;
    const mine = state.orders.filter((o) => isMineOrder(o) && o.side === side);
    const nearTarget = (o: GridOrder) => target > 0 && stepsAway(o.price, target, state.factor) < 0.5;
    const probes = mine.filter((o) => o.impulseProbe);
    const onTarget = mine.filter((o) => !o.impulseProbe && nearTarget(o));
    onTarget.sort((a, b) => {
      if (isHoldOrder(a) !== isHoldOrder(b)) return isHoldOrder(a) ? 1 : -1;
      const da = target > 0 ? Math.abs(a.price - target) : 0;
      const db = target > 0 ? Math.abs(b.price - target) : 0;
      if (Math.abs(da - db) > 1e-12) return da - db;
      return b.qty - a.qty;
    });
    const anchor = onTarget[0];
    const anchors = anchor ? [anchor, ...probes] : [...probes];
    const anchorIds = new Set(anchors.map((o) => o.id));
    const candidates = mine
      .filter((o) => !anchorIds.has(o.id))
      .sort((a, b) => {
        const da = target > 0 ? Math.abs(a.price - target) : Math.abs(a.price - state.mark);
        const db = target > 0 ? Math.abs(b.price - target) : Math.abs(b.price - state.mark);
        if (Math.abs(da - db) > 1e-9) return da - db;
        return b.qty - a.qty;
      });
    let bunchKept = false;
    const sideKept = [...anchors];
    for (const order of candidates) {
      if (isHoldOrder(order) || isPlusPackOrder(state, order) || order.partialHedge) {
        sideKept.push(order);
        continue;
      }
      const steps = target > 0 ? stepsAway(order.price, target, state.factor) : Number.POSITIVE_INFINITY;
      const bunchSlot = !bunchKept && target > 0 && steps >= 0.7 && steps <= 1.4;
      if (bunchSlot) {
        bunchKept = true;
        sideKept.push(order);
        continue;
      }
      suppressPendingPlace(state, order);
      dropOrder(state, order, `proximity ${prox.toFixed(2)}% — not ±1 around last fill`);
    }
    kept.push(...sideKept);
  }
  state.orders = kept;
  keepLiveHoldIds(state);
  pruneCrowdedTickets(state, targets);
}

function pruneCrowdedTickets(state: EngineState, targets: { side: Side; price: number }[]) {
  const next: OpenHold[] = [];
  for (const side of ["buy", "sell"] as const) {
    const target = targets.find((t) => t.side === side)?.price ?? 0;
    const tickets = state.openHolds.filter((t) => t.side === side);
    const keptOrders = state.orders.filter((o) => o.side === side && isMineOrder(o));
    const bunchies = tickets.filter((t) => {
      if (!(target > 0)) return false;
      const steps = stepsAway(t.price, target, state.factor);
      return steps >= 0.7 && steps <= 1.4;
    });
    bunchies.sort(
      (a, b) =>
        Math.abs(stepsAway(a.price, target, state.factor) - 1) - Math.abs(stepsAway(b.price, target, state.factor) - 1),
    );
    const bunch = bunchies[0];
    for (const ticket of tickets) {
      if (keptOrders.some((o) => sameRung(o.price, ticket.price, state.factor))) {
        next.push(ticket);
        continue;
      }
      if (bunch && ticket === bunch) {
        next.push(ticket);
      }
    }
  }
  state.openHolds = next;
}

function cleanInvalid(state: EngineState) {
  if (!fillAnchor(state)) return;
  if (isAccumulate(state)) {
    const allowed = accumulateTargets(state);
    const keep: GridOrder[] = [];
    for (const order of state.orders) {
      if (!isMineOrder(order)) {
        keep.push(order);
        continue;
      }
      const onTarget = allowed.some((t) => t.side === order.side && sameRung(t.price, order.price, state.factor));
      const withinLevel =
        !isHoldOrder(order) &&
        allowed.some((t) => t.side === order.side && stepsAway(t.price, order.price, state.factor) <= 0.15);
      if (onTarget || withinLevel || isHoldOrder(order) || isPlusPackOrder(state, order) || order.partialHedge) {
        keep.push(order);
        continue;
      }
      dropOrder(
        state,
        order,
        `not in allowed set (${allowed.map((t) => `${t.side[0]}${t.price.toFixed(state.config.market.priceDecimals)}`).join(" ") || "none"})`,
      );
    }
    state.orders = keep;
    cleanCrowded(state);
    return;
  }
  const levels = validLevels(state);
  const m = state.config.market;
  const keep: GridOrder[] = [];
  for (const order of state.orders) {
    if (!isMineOrder(order) || isHoldOrder(order) || order.partialHedge) keep.push(order);
  }
  const mine = state.orders.filter((o) => isMineOrder(o) && !o.partialHedge);
  const targetOf = (side: Side) => (side === "buy" ? levels.buy : levels.sell);
  mine.sort((a, b) => Math.abs(a.price - targetOf(a.side)) - Math.abs(b.price - targetOf(b.side)));
  const keptMine: Record<Side, boolean> = { buy: false, sell: false };
  const rungTaken = (side: Side, price: number) =>
    keep.some((k) => k.side === side && sameRung(k.price, price, state.factor));
  for (const order of mine) {
    if (rungTaken(order.side, order.price)) {
      dropOrder(
        state,
        order,
        `duplicate ${order.side} ${order.price.toFixed(m.priceDecimals)} — rung occupied`,
      );
      continue;
    }
    const tgt = targetOf(order.side);
    if (!sameRung(order.price, tgt, state.factor)) {
      dropOrder(
        state,
        order,
        `extra ${order.side} (only ±1: ${levels.buy.toFixed(m.priceDecimals)} / ${levels.sell.toFixed(m.priceDecimals)})`,
      );
      continue;
    }
    if (keptMine[order.side]) {
      dropOrder(state, order, `duplicate ${order.side} — already have ±1`);
      continue;
    }
    keep.push(order);
    keptMine[order.side] = true;
  }
  state.orders = keep;
}

function isPlusPackOrder(state: EngineState, order: GridOrder): boolean {
  const pack = state.plusPack;
  if (!pack) return false;
  const filled = ticketsIn(pack);
  const buyStillOpen = !pack.bought || pack.filled + 1e-9 < pack.tickets;
  if (order.side === "buy" && buyStillOpen && sameRung(order.price, pack.buyPrice, state.factor)) return true;
  if (pack.bought && pack.sold < filled && order.side === "sell") {
    const px = pack.sellPrices[pack.sold] ?? 0;
    return px > 0 && sameRung(order.price, px, state.factor);
  }
  return false;
}

function filledPackBuy(state: EngineState, buyPrice: number): boolean {
  return state.lastFillSide === "buy" && state.lastFillPrice != null && sameRung(state.lastFillPrice, buyPrice, state.factor);
}

function ticketsIn(pack: NonNullable<EngineState["plusPack"]>): number {
  return Math.floor(pack.filled + 1e-9);
}

function markPackBought(pack: NonNullable<EngineState["plusPack"]>): void {
  pack.bought = true;
  if (pack.filled < 0.5) pack.filled = pack.tickets;
}

function clearPackOrders(state: EngineState, why: string): void {
  for (const order of [...state.orders]) {
    if (!isPlusPackOrder(state, order)) continue;
    dropOrder(state, order, why);
  }
  state.orders = state.orders.filter((o) => !isPlusPackOrder(state, o));
}

/** A filled buy already sits under the sell three levels above this pack buy. */
function coversThreeUp(state: EngineState, buyPrice: number): boolean {
  let px = buyPrice;
  const dec = state.config.market.priceDecimals;
  for (let i = 0; i < 3; i++) px = upLevel(px, state.factor, dec);
  return buyUnder(state, px);
}

/** True when a reduce sell can be placed above the average, or above a cheaper buy. */
function canSellInPlus(state: EngineState): boolean {
  if (isFlat(state) || state.position.size <= 0) return false;
  const levels = fillAnchor(state) ? validLevels(state) : null;
  const prices = [levels?.sell ?? 0, state.mark];
  return prices.some((px) => px > 0 && buyUnder(state, px));
}

export function totalCapUsd(state: EngineState): number {
  const mult = state.config.market.buyCapEquityMult ?? 3;
  return Math.max(0, equity(state) * mult);
}

export function totalUsedUsd(state: EngineState): number {
  if (state.portfolioUsedUsd > 0) return state.portfolioUsedUsd;
  return buyUsedUsd(state);
}

function plusTickets(state: EngineState): number {
  const ticket = state.config.orderNotional;
  if (!(ticket > 0)) return 0;
  // One 3-level buy, only so a sell can sit above. Level-down and bunches fill the sleeve.
  const room = totalCapUsd(state) - totalUsedUsd(state);
  if (room + 1e-9 < ticket * 3) return 0;
  return 3;
}

/** One pack order. A buy is the whole ladder. A sell is one ticket, reduce-only. */
function placePackOrder(state: EngineState, side: Side, price: number, tickets: number, why: string): void {
  const m = state.config.market;
  const ticket = state.config.orderNotional;
  const shared = {
    rungOnly: true,
    allowExtra: true,
    allowStackedHold: true,
    allowImpulse: true,
    escapeCap: true,
  };
  if (side === "buy") {
    const usd = Math.max(1, tickets) * ticket;
    placeLimit(state, "buy", price, why, {
      ...shared,
      qty: baseQty(price, usd, m.sizeDecimals),
      notionalUsd: usd,
      ignoreJustFilled: true,
      atMark: true,
    });
    return;
  }
  const qty = roundQty(Math.min(baseQty(price, ticket, m.sizeDecimals), state.position.size), m.sizeDecimals);
  if (!meetsExchangeMins(state, qty, price)) return;
  placeLimit(state, "sell", price, why, { ...shared, qty, reduceOnly: true, closePlus: true });
}

function releasePlusPack(state: EngineState, why: string) {
  if (!state.plusPack) return;
  clearPackOrders(state, why);
  state.plusPack = null;
  pushLog(state, "info", why);
}

function notePackFill(state: EngineState, fill: Fill) {
  const pack = state.plusPack;
  if (!pack) return;
  const m = state.config.market;
  const one = baseQty(fill.price, state.config.orderNotional, m.sizeDecimals);
  const got = one > 0 ? fill.qty / one : 0;
  if (fill.side === "buy" && sameRung(fill.price, pack.buyPrice, state.factor)) {
    pack.filled = Math.min(pack.tickets, pack.filled + got);
    if (pack.filled >= 0.5) pack.bought = true;
    pushLog(
      state,
      "info",
      `plus-pack real buys ${pack.filled.toFixed(2)}/${pack.tickets} on ${m.symbol}`,
    );
    return;
  }
  const px = pack.sellPrices[pack.sold] ?? 0;
  if (pack.bought && fill.side === "sell" && px > 0 && sameRung(fill.price, px, state.factor) && pack.sold < pack.tickets) {
    pack.sold += 1;
    pushLog(state, "info", `plus-pack sold ${pack.sold}/${Math.floor(pack.filled)} on ${m.symbol}`);
  }
}

function noteRealBuy(state: EngineState, fill: Fill, bunch: boolean) {
  notePackFill(state, fill);
  if (fill.side !== "buy") return;
  const one = baseQty(fill.price, state.config.orderNotional, state.config.market.sizeDecimals);
  if (!(one > 0)) return;
  const got = fill.qty / one;
  state.buyTickets += got;
  if (bunch) state.bunchTickets += got;
}

function placePlusSells(state: EngineState) {
  const pack = state.plusPack;
  if (!pack || !pack.bought || pack.sold >= ticketsIn(pack)) return;
  if (state.impulse === "buy") return;
  let px = pack.sellPrices[pack.sold];
  if (!(px > 0)) return;
  const m = state.config.market;
  // Price already traded through this pack sell. Cancel it and rest one level above the mark.
  if (px <= state.mark) {
    for (const order of [...state.orders]) {
      if (isPlusPackOrder(state, order)) dropOrder(state, order, "pack sell traded through — sell above");
    }
    px = upLevel(state.mark, state.factor, m.priceDecimals);
    pack.sellPrices[pack.sold] = px;
  }
  if (state.orders.some((o) => o.side === "sell" && sameRung(o.price, px, state.factor))) return;
  placePackOrder(state, "sell", px, 1, `plus-pack sell ${pack.sold + 1}/${pack.tickets}`);
}

function packSellsAbove(state: EngineState, buyPrice: number, tickets: number): number[] {
  const decimals = state.config.market.priceDecimals;
  const sellPrices: number[] = [];
  let px = buyPrice;
  for (let i = 0; i < tickets; i++) {
    px = upLevel(px, state.factor, decimals);
    sellPrices.push(px);
  }
  return sellPrices;
}

function buyOnRung(state: EngineState, price: number): boolean {
  return state.orders.some((o) => o.side === "buy" && sameRung(o.price, price, state.factor));
}

function buyAlreadyNear(state: EngineState, price: number): boolean {
  return state.orders.some(
    (o) => isMineOrder(o) && o.side === "buy" && stepsAway(o.price, price, state.factor) < 1 - 1e-9,
  );
}

function aboveLastSell(state: EngineState, price: number): boolean {
  return state.lastFillSide === "sell" && (state.lastFillPrice ?? 0) > 0 && price > state.lastFillPrice!;
}

/** One ticket at the market. The next ticket waits until that one fills, and the pack stops at 4. */
function syncPlusPack(state: EngineState): void {
  if (!isAccumulate(state) || !(state.mark > 0)) return;
  if (isFlat(state) || state.position.size <= 0) {
    if (state.plusPack) releasePlusPack(state, "plus-pack off — flat");
    return;
  }
  const ticket = state.config.orderNotional;
  const packNow = state.plusPack;
  if (packNow && !packNow.bought && filledPackBuy(state, packNow.buyPrice)) markPackBought(packNow);
  const covered = coversThreeUp(state, roundPrice(state.mark, state.config.market.priceDecimals));
  // A filled buy already under the +3 sell means the pack is not missing. Its own fill still has to be sold.
  if (state.plusPack && covered && !state.plusPack.bought) {
    releasePlusPack(state, "plus-pack off — a buy already covers three up");
    return;
  }
  if (!state.plusPack && covered) return;
  const pack = state.plusPack;
  if (pack) {
    if (!pack.bought && pack.openedAt > 0 && state.now - pack.openedAt >= 30 * 60_000 && state.mark < pack.buyPrice) {
      clearPackOrders(state, "ticket 30m — new mark");
      const m = state.config.market;
      const buyPrice = roundPrice(state.mark, m.priceDecimals);
      pack.buyPrice = buyPrice;
      pack.sellPrices = packSellsAbove(state, buyPrice, pack.tickets);
      pack.openedAt = state.now;
      placePackOrder(state, "buy", buyPrice, pack.tickets, "plus-pack 3 lvl at new mark");
      pushLog(state, "info", `plus-pack unfilled 30m — buy moved to ${buyPrice.toFixed(m.priceDecimals)}`);
      return;
    }
    if (!pack.bought && pack.openedAt > 0 && (state.lastFillAt ?? 0) >= pack.openedAt && filledPackBuy(state, pack.buyPrice)) {
      markPackBought(pack);
    }
    if (pack.sold >= pack.tickets) {
      releasePlusPack(state, "plus-pack done — sold one by one");
      return;
    }
    if (
      pack.bought &&
      pack.sold >= ticketsIn(pack) &&
      pack.sold >= 1 &&
      pack.filled + 1e-9 >= pack.tickets &&
      !buyOnRung(state, pack.buyPrice)
    ) {
      releasePlusPack(state, "plus-pack done — sold what was really bought");
      return;
    }
    if (!pack.bought && plusTickets(state) >= 3 && state.impulse === "none" && !upLegOpen(state)) {
      const restingBuy = buyOnRung(state, pack.buyPrice);
      const nearBuy = buyAlreadyNear(state, pack.buyPrice);
      const blocked = aboveLastSell(state, pack.buyPrice);
      if (!restingBuy && !nearBuy && !blocked) {
        placePackOrder(state, "buy", pack.buyPrice, pack.tickets, "plus-pack 3 lvl at market");
      }
    }
    if (pack.bought) placePlusSells(state);
    return;
  }
  if (state.impulse === "buy" || upLegOpen(state)) return;
  const n = plusTickets(state);
  if (n < 1) return;
  const m = state.config.market;
  const buyPrice = roundPrice(state.mark, m.priceDecimals);
  if (coversThreeUp(state, buyPrice)) return;
  if (aboveLastSell(state, buyPrice)) return;
  if (buyAlreadyNear(state, buyPrice)) return;
  const sellPrices = packSellsAbove(state, buyPrice, n);
  state.plusPack = { buyPrice, tickets: n, sellPrices, openedAt: state.now, bought: false, filled: 0, sold: 0 };
  placePackOrder(state, "buy", buyPrice, n, "plus-pack 3 lvl at market");
  pushLog(state, "info", `plus-pack buy ${n} × $${ticket} at ${buyPrice.toFixed(m.priceDecimals)} — missing buy, so a sell can sit above`);
}

/** Inside one spacing of a bunch, add the size. His own order at that distance is rejected instead. */
function sumInsideBunch(state: EngineState, side: Side, price: number, opts: PlaceOpts): boolean {
  if (!opts.holdUntilFill) return false;
  if (!isAccumulate(state) || !(state.mark > 0)) return false;
  const near = state.orders.filter(
    (o) =>
      isMineOrder(o) &&
      isHoldOrder(o) &&
      o.side === side &&
      !sameRung(o.price, price, state.factor) &&
      stepsAway(o.price, price, state.factor) < 1 - 1e-9,
  );
  if (near.length === 0) return false;
  const add = opts.qty ?? baseQty(price, state.config.orderNotional, state.config.market.sizeDecimals);
  let total = add;
  let far = price;
  for (const bunch of near) {
    total += bunch.qty;
    const bunchFarther =
      restsBeyondMarket(side, bunch.price, state.mark) &&
      Math.abs(bunch.price - state.mark) > Math.abs(far - state.mark) + 1e-12;
    if (bunchFarther) far = bunch.price;
  }
  for (const bunch of near) {
    suppressPendingPlace(state, bunch);
    takeOff(state, bunch, "spacing sum into bunch");
  }
  const qty = roundQty(total, state.config.market.sizeDecimals);
  placeLimit(state, side, far, "spacing sum bunch", {
    qty,
    reduceOnly: side === "sell" || Boolean(opts.reduceOnly),
    holdUntilFill: true,
    allowStackedHold: true,
    allowImpulse: true,
    allowExtra: true,
    ignoreJustFilled: true,
  });
  const m = state.config.market;
  pushLog(
    state,
    "info",
    `spacing sum ${side.toUpperCase()} ${far.toFixed(m.priceDecimals)} × ${qty.toFixed(m.sizeDecimals)} — bunch inside one spacing`,
  );
  return true;
}

function recenter(state: EngineState, reason: string) {
  cancelAll(state, reason);
  pushLog(state, "clean", `${reason} — wait for a fill; will not seed ±1 from mark`);
}

function followPack(state: EngineState): void {
  if (!isAccumulate(state)) return;
  syncPlusPack(state);
  const packOpen =
    state.plusPack != null && state.plusPack.bought && state.plusPack.sold >= 1 && state.plusPack.sold < state.plusPack.tickets;
  if (state.plusPack && state.plusPack.filled < 0.5 && !packOpen) {
    const ticketLive = state.orders.some((o) => isMineOrder(o) && isPlusPackOrder(state, o));
    const bunchLive = state.orders.some((o) => isMineOrder(o) && isHoldOrder(o));
    if (!ticketLive && !bunchLive) releasePlusPack(state, "plus-pack off — nothing on the book, back to ±1");
  }
}

export function maintainPair(state: EngineState, why: string) {
  if (!state.config.armed) return;
  if (!fillAnchor(state)) {
    if (isAccumulate(state) && state.mark > 0) {
      const px = roundPrice(state.mark, state.config.market.priceDecimals);
      setCenter(state, px);
      ratchetHighest(state, px, "first-run seed from mark");
      pushLog(
        state,
        "info",
        `lastFill seeded from mark ${px.toFixed(state.config.market.priceDecimals)} (first run — place −1)`,
      );
    } else {
      if (!state.logs.some((l) => l.message.includes("no lastFill"))) {
        pushLog(state, "gate", "no lastFill — waiting for a fill before placing ±1");
      }
      return;
    }
  }
  if (isAccumulate(state)) {
    followPack(state);
    if (state.impulse === "buy" || state.impulse === "sell") return;
    const packOpen =
      state.plusPack != null && state.plusPack.bought && state.plusPack.sold >= 1 && state.plusPack.sold < state.plusPack.tickets;
    const levels = validLevels(state);
    const needSell = pairSide(state, "sell") && state.position.size > 0 && !hasNear(state, levels.sell, "sell");
    // Cool already closed the impulse. The ±1 buy comes back. The 3-pack still waits out the high.
    const needBuy = pairSide(state, "buy") && underTotalCap(state) && !hasNear(state, levels.buy, "buy");
    if (needSell) {
      placeLimit(state, "sell", levels.sell, why, {
        reduceOnly: true,
        rungOnly: packOpen,
        allowStackedHold: packOpen,
      });
    }
    if (needBuy) placeLimit(state, "buy", levels.buy, why, { allowStackedHold: true });
    return;
  }
  const levels = validLevels(state);
  const needSell = pairSide(state, "sell") && !hasNear(state, levels.sell, "sell");
  const needBuy = pairSide(state, "buy") && !hasNear(state, levels.buy, "buy");
  if (needSell) placeLimit(state, "sell", levels.sell, why);
  if (needBuy) placeLimit(state, "buy", levels.buy, why);
}

function lockFixedSpacing(state: EngineState) {
  const m = state.config.market;
  state.spacingPct = m.defaultSpacingPct;
  state.factor = m.defaultFactor;
  state.lastAppliedSpacingPct = m.defaultSpacingPct;
  state.pauseNewOpens = false;
  if (state.regime !== "normal") state.regime = "normal";
}

function rememberCampaign(state: EngineState, side: "buy" | "sell", freshOrigin: number, mark: number): boolean {
  const same = state.campaignSide === side && state.campaignOrigin != null && state.campaignOrigin > 0;
  if (!same) {
    state.campaignSide = side;
    state.campaignOrigin = freshOrigin;
    state.campaignBunched = false;
  }
  state.campaignExtreme = mark;
  return same;
}

function seedStall(state: EngineState) {
  state.stallSince = state.now;
  const ref = state.impulseExtreme != null && state.impulseExtreme > 0 ? state.impulseExtreme : state.mark;
  state.stallHigh = ref;
  state.stallLow = ref;
}

function resetStall(state: EngineState) {
  if (state.stallHigh != null && state.stallHigh > 0) {
    state.stallHeldExtreme = state.stallHigh;
    state.stallHeldMs = state.stallSince != null ? Math.max(0, state.now - state.stallSince) : 0;
  }
  state.stallSince = null;
  state.stallHigh = null;
  state.stallLow = null;
}

/** One price tick, as a percent of this price. A move smaller than this is not a new level. */
function oneTickPct(state: EngineState, ref: number): number {
  if (!(ref > 0)) return 0;
  return (10 ** -state.config.market.priceDecimals / ref) * 100;
}

/** Percent `price` has moved from `ref` with the leg. Up: above the ref. Down: below it. */
function withLegPct(side: "buy" | "sell", ref: number, price: number): number {
  if (!(ref > 0) || !(price > 0)) return 0;
  return side === "buy" ? ((price - ref) / ref) * 100 : ((ref - price) / ref) * 100;
}

function otherSide(side: "buy" | "sell"): "buy" | "sell" {
  return side === "buy" ? "sell" : "buy";
}

function legName(side: "buy" | "sell" | "none" | null): string {
  if (side === "sell") return "DOWN";
  if (side === "buy") return "UP";
  return "FLAT";
}

function retraceOf(state: EngineState, impulse: "buy" | "sell"): number {
  const ext = state.impulseExtreme ?? state.mark;
  return -withLegPct(impulse, ext, state.mark);
}

/** A print counts as a new extreme only past a quarter of one level. */
function acceptExtreme(state: EngineState): boolean {
  if (state.impulse !== "buy" && state.impulse !== "sell") return false;
  const noise = (state.spacingPct * 0.25) / 100;
  const ext = state.impulseExtreme;
  const up = state.impulse === "buy";
  const pushed =
    ext != null && ext > 0 && (up ? state.mark > ext * (1 + noise) : state.mark < ext * (1 - noise));
  if (!(ext != null && ext > 0) || pushed) {
    state.impulseExtreme = state.mark;
    state.campaignExtreme = state.mark;
  }
  return pushed;
}

/** True when price has stayed within ±1 level of this clock's extreme for the book's stall.
 *  A smaller new extreme does not restart it. One full new level is restarted by the caller. */
function noteStall(state: EngineState): boolean {
  if (state.stallSince == null || !(state.stallHigh != null && state.stallHigh > 0)) {
    seedStall(state);
    return false;
  }
  const ref = state.stallHigh;
  const pct = ((state.mark - ref) / ref) * 100;
  const tickPct = oneTickPct(state, ref);
  if (Math.abs(pct) > state.spacingPct + tickPct + 1e-9) return false;
  return state.now - state.stallSince >= state.config.market.coolStallMs;
}

/** A new extreme one full level past the clock anchor starts the clock again. A smaller one does not. */
function renewStallOnNewLevel(state: EngineState): boolean {
  const ref = state.stallHigh;
  const ext = state.impulseExtreme;
  if (!(ref != null && ref > 0) || !(ext != null && ext > 0)) return false;
  if (state.impulse !== "buy" && state.impulse !== "sell") return false;
  const extPct = withLegPct(state.impulse, ref, ext);
  if (!(extPct > 0)) return false;
  const tickPct = oneTickPct(state, ext);
  if (extPct + tickPct + 1e-9 < state.spacingPct) return false;
  seedStall(state);
  return true;
}

/** The leg is over. Remember its size and the level the next bunch counts from. */
function finishLeg(state: EngineState): void {
  state.lastLegPct = Number(Math.max(state.lastLegPct, impulseMovePct(state)).toFixed(3));
  if (state.impulse === "buy" || state.impulse === "sell") state.lastLegSide = state.impulse;
  noteImpulsePct(state, true);
  state.impulseAnchor = state.mark;
  state.impulseLegOrigin = countLegOrigin(state);
}

function updateImpulse(state: EngineState, input: StepInput) {
  state.impulseStarted = false;
  state.impulseSwitched = false;
  if (input.minuteCandle) state.minuteCandle = input.minuteCandle;
  if (!(state.mark > 0)) return;
  if (
    state.impulse === "none" &&
    state.campaignBunched &&
    !state.orders.some((o) => isHoldOrder(o) && !o.impulseProbe) &&
    state.openHolds.length === 0
  ) {
    const ref =
      state.campaignExtreme != null && state.campaignExtreme > 0 ? state.campaignExtreme : state.campaignOrigin;
    const side = state.campaignSide;
    if (ref != null && ref > 0 && (side === "buy" || side === "sell")) {
      const pct = withLegPct(side, ref, state.mark);
      if (pct + 1e-9 >= state.spacingPct) state.campaignBunched = false;
    }
  }
  const measuredFrom =
    state.impulse === "none"
      ? (state.impulseAnchor ?? fillAnchor(state) ?? state.mark)
      : (state.impulseOrigin ?? state.impulseAnchor ?? fillAnchor(state) ?? state.mark);
  const resolvedRaw = excursionImpulse({
    prev: state.impulse,
    mark: state.mark,
    anchor: measuredFrom,
    extreme: state.impulseExtreme,
    trigger: state.config.market.impulseTriggerPct,
    cool: Number.POSITIVE_INFINITY,
  });
  let resolved = resolvedRaw;
  if (
    state.impulse === "none" &&
    resolved.impulse === "none" &&
    state.campaignSide &&
    state.campaignOrigin != null &&
    state.campaignExtreme != null &&
    state.mark > 0
  ) {
    const extended = withLegPct(state.campaignSide, state.campaignExtreme, state.mark) > 0;
    const reached = withLegPct(state.campaignSide, state.campaignOrigin, state.mark) >= state.config.market.impulseTriggerPct;
    if (extended && reached && !state.campaignBunched) {
      resolved = {
        impulse: state.campaignSide,
        deltaPct: ((state.mark - state.campaignOrigin) / state.campaignOrigin) * 100,
        retracePct: 0,
      };
    }
  }
  let coolWhy: "giveback" | "stall" | null = null;
  let switchTo: "buy" | "sell" | null = null;
  if (
    (resolved.impulse === "buy" || resolved.impulse === "sell") &&
    resolved.impulse === state.impulse
  ) {
    acceptExtreme(state);
    const retrace = retraceOf(state, resolved.impulse);
    const ext = state.impulseExtreme ?? state.mark;
    const tickPct = oneTickPct(state, ext);
    const gaveLevel = retrace + tickPct + 1e-9 >= state.spacingPct;
    const flipped = retrace + tickPct + 1e-9 >= state.config.market.impulseTriggerPct;
    if (renewStallOnNewLevel(state)) {
      pushLog(
        state,
        "impulse",
        `stall clock restarted — extreme renewed by one level (${(state.impulseExtreme ?? state.mark).toFixed(state.config.market.priceDecimals)})`,
      );
    } else if (flipped) {
      switchTo = otherSide(resolved.impulse);
      resolved = { impulse: switchTo, deltaPct: resolved.deltaPct, retracePct: retrace };
    } else if (gaveLevel) {
      coolWhy = "giveback";
      resolved = { impulse: "none", deltaPct: resolved.deltaPct, retracePct: retrace };
    } else if (impulseMovePct(state) + 1e-9 >= state.config.market.impulseTriggerPct && noteStall(state)) {
      coolWhy = "stall";
      resolved = { impulse: "none", deltaPct: resolved.deltaPct, retracePct: retrace };
    }
  }
  if (resolved.impulse !== state.impulse) {
    if (switchTo) {
      const finished = state.impulse;
      finishLeg(state);
      const turn = state.impulseExtreme ?? state.mark;
      state.impulseSwitched = true;
      state.impulseCooledFrom = finished === "buy" || finished === "sell" ? finished : null;
      state.impulseTurn = turn;
      rememberCampaign(state, switchTo, turn > 0 ? turn : state.mark, state.mark);
      state.impulseOrigin = turn > 0 ? turn : state.mark;
      state.impulseExtreme = state.mark;
      seedStall(state);
      const was = legName(finished);
      const dir = legName(switchTo);
      pushLog(
        state,
        "impulse",
        `${was} impulse switch → ${dir} — one bunch now (giveback ${resolved.retracePct.toFixed(3)}%)`,
      );
    } else if (resolved.impulse === "none") {
      finishLeg(state);
      const finished = legName(state.impulse);
      const how =
        coolWhy === "stall"
          ? `stall inside one level (${state.config.market.coolStallMs >= 5 * 60_000 ? `${Math.round(state.config.market.coolStallMs / 60_000)}m` : `${Math.round(state.config.market.coolStallMs / 1000)}s`} book, one ${state.spacingPct}% level)`
          : `giveback ${resolved.retracePct.toFixed(3)}% — one level is ${state.spacingPct}%`;
      state.impulseJustCooled = true;
      state.impulseCooledFrom = state.impulse;
      state.impulseTurn = state.impulseExtreme;
      resetStall(state);
      pushLog(state, "impulse", `${finished} impulse cool — ${how} — one bunch at the mark, no flip`);
    } else {
      const dir = legName(resolved.impulse);
      const continued = rememberCampaign(state, resolved.impulse, measuredFrom, state.mark);
      state.impulseStarted = true;
      state.impulseOrigin = state.campaignOrigin ?? measuredFrom;
      state.impulseExtreme = state.mark;
      state.impulseTurn = null;
      state.legGridFill = null;
      seedStall(state);
      const startPx = (state.campaignOrigin ?? measuredFrom).toFixed(state.config.market.priceDecimals);
      pushLog(
        state,
        "impulse",
        continued
          ? `${dir} impulse continue from ${startPx} — no order until a full level back or a stall (Δ ${resolved.deltaPct.toFixed(3)}%)`
          : `${dir} impulse start — following, bunch waits for one level back or a stall (Δ ${resolved.deltaPct.toFixed(3)}%)`,
      );
    }
  }
  state.impulse = resolved.impulse;
  state.impulseDeltaPct = resolved.deltaPct;
  if (resolved.impulse !== "buy") state.upProbe = false;
  if (resolved.impulse === "buy" || resolved.impulse === "sell") noteImpulsePct(state, false);
  else if (!(state.impulseAnchor != null && state.impulseAnchor > 0) && state.mark > 0) state.impulseAnchor = state.mark;
  chaseParked(state);
}

function updateCadence(state: EngineState) {
  const vel5 = Math.abs(velocityPct(state.markHistory, state.mark, state.now, VELOCITY_SPIKE_WINDOW_MS));
  const recentFill =
    state.lastFillAt != null && state.now - state.lastFillAt <= RECENT_FILL_ELEVATED_MS;
  const elevated =
    recentFill || vel5 >= VELOCITY_SPIKE_PCT || state.impulse !== "none";
  state.elevated = elevated;
  state.cycleMs = elevated ? state.config.market.elevatedCycleMs : state.config.market.baseCycleMs;
}

export function setArmed(state: EngineState, armed: boolean): EngineState {
  if (state.config.armed === armed) return state;
  state.config = { ...state.config, armed };
  if (armed) {
    pushLog(state, "info", "armed — restore ±1 around last fill");
    if (state.accountSource === "live") {
      cleanInvalid(state);
      if (isAccumulate(state)) keepOnePerSide(state);
      maintainPair(state, "arm restore ±1");
    }
  } else {
    cancelAll(state, "disarmed");
    state.openHolds = [];
    pushLog(state, "info", "disarmed — working limits cancelled");
  }
  return state;
}

export function setDynamic(state: EngineState, _on: boolean): EngineState {
  if (state.config.dynamicSpacing) {
    state.config = { ...state.config, dynamicSpacing: false };
  }
  pushLog(state, "info", `spacing fixed ${state.config.market.defaultSpacingPct.toFixed(2)}% — ATR adaptive off`);
  return state;
}

export function setOrderNotional(state: EngineState, usd: number): EngineState {
  const next = Math.round(Number(usd));
  if (!Number.isFinite(next) || next < 10 || next > 10_000) {
    pushLog(state, "warn", `notional rejected ${usd} (use 10–10000)`);
    return state;
  }
  if (state.config.orderNotional === next) return state;
  const prev = state.config.orderNotional;
  state.config = { ...state.config, orderNotional: next };
  pushLog(state, "info", `notional $${prev} → $${next} / level`);
  if (state.config.armed) {
    cancelAll(state, `notional change $${prev} → $${next}`);
    maintainPair(state, "re-place ±1 after notional change");
  }
  return state;
}

export function flattenAtMark(state: EngineState): EngineState {
  if (isFlat(state) || state.mark <= 0) return state;
  const qty = Math.abs(state.position.size);
  const side: Side = state.position.size < 0 ? "buy" : "sell";
  if (state.accountSource === "live") {
    cancelAll(state, "flatten");
    state.openHolds = [];
    emit(state, { type: "place", side, price: roundPrice(state.mark, state.config.market.priceDecimals), qty, why: "flatten", reduceOnly: true });
    pushLog(state, "info", `flatten ${side.toUpperCase()} ${qty.toFixed(1)} @ mark (reduce-only limit)`);
    return state;
  }
  applyFill(state, {
    orderId: "flatten",
    side,
    price: state.mark,
    qty,
    ts: state.now,
  });
  cancelAll(state, "flatten");
  state.openHolds = [];
  pushLog(state, "info", `flatten ${side.toUpperCase()} ${qty.toFixed(1)} @ ${state.mark.toFixed(5)}`);
  return state;
}

export function resetSession(state: EngineState): EngineState {
  const config = { ...state.config, armed: false, startingEquity: 0 };
  const next = createInitialState(config);
  next.now = state.now;
  next.mark = state.mark;
  pushLog(next, "info", "session reset — waiting for live account");
  return next;
}

function reliefStillOpen(state: EngineState): boolean {
  const relief = state.relief;
  if (!relief) return false;
  return state.orders.some(
    (o) => o.side === "sell" && (isHoldOrder(o) || isMineOrder(o)) && sameRung(o.price, relief.price, state.factor),
  );
}

function pullRelief(state: EngineState): { qty: number; price: number } | null {
  const relief = state.relief;
  if (!relief) return null;
  const sold = Math.max(0, relief.baselinePos - state.position.size);
  const qty = roundQty(Math.min(relief.qty, sold), state.config.market.sizeDecimals);
  const price = relief.price;
  state.relief = null;
  return qty > 0 ? { qty, price } : null;
}

function lowerBunchForRecuperate(
  state: EngineState,
  soldAt: number,
  start: number,
): { price: number; qty: number } | null {
  const seen: { price: number; qty: number }[] = [];
  for (const ticket of state.openHolds) {
    if (ticket.side !== "buy" || !(ticket.price < soldAt - 1e-12) || !(ticket.price < start - 1e-12)) continue;
    seen.push({ price: ticket.price, qty: ticket.qty });
  }
  for (const order of state.orders) {
    if (!isHoldOrder(order) || order.side !== "buy") continue;
    if (!(order.price < soldAt - 1e-12) || !(order.price < start - 1e-12)) continue;
    if (seen.some((hit) => sameRung(hit.price, order.price, state.factor))) continue;
    seen.push({ price: order.price, qty: order.qty });
  }
  if (seen.length === 0) return null;
  return seen.reduce((a, b) => (a.price > b.price ? a : b));
}

function recuperatePlace(state: EngineState, price: number, qty: number, why: string): boolean {
  return placeLimit(state, "buy", price, why, {
    qty,
    allowExtra: true,
    allowImpulse: true,
    holdUntilFill: true,
  });
}

function placeRecuperate(state: EngineState, qty: number, soldAt: number) {
  const m = state.config.market;
  const clip = roundQty(qty, m.sizeDecimals);
  if (!(clip > 0)) return;
  const cool = state.mark;
  if (cool < soldAt - 1e-12) {
    const mid = roundPrice(cool, m.priceDecimals);
    if (!meetsExchangeMins(state, clip, mid)) {
      pushLog(state, "impulse", "cap-relief filled but recuperate skipped — qty below min");
      return;
    }
    if (!recuperatePlace(state, mid, clip, "recuperate cap-relief")) {
      pushLog(state, "impulse", "cap-relief recuperate not placed");
      return;
    }
    noteGridFill(state, mid, "buy", state.now);
    state.impulseAnchor = mid;
    pushLog(
      state,
      "place",
      `recuperate BUY ${mid.toFixed(m.priceDecimals)} × ${clip.toFixed(m.sizeDecimals)} — cool is below the sell ${soldAt.toFixed(m.priceDecimals)}`,
      { side: "buy", price: mid, qty: clip, hold: true },
    );
    return;
  }
  const start = state.campaignOrigin ?? state.impulseOrigin ?? fillAnchor(state) ?? soldAt;
  const bunch = lowerBunchForRecuperate(state, soldAt, start);
  if (bunch) {
    const merged = roundQty(bunch.qty + clip, m.sizeDecimals);
    for (const order of [...state.orders]) {
      if (order.side !== "buy" || !sameRung(order.price, bunch.price, state.factor)) continue;
      emitCancel(state, order, "add recuperate onto lower bunch");
      state.orders = state.orders.filter((o) => o.id !== order.id);
      forgetOpenHold(state, order);
    }
    state.openHolds = state.openHolds.filter(
      (t) => !(t.side === "buy" && sameRung(t.price, bunch.price, state.factor)),
    );
    if (!recuperatePlace(state, bunch.price, merged, "recuperate added to bunch below impulse start")) {
      pushLog(state, "impulse", "recuperate not added to the lower bunch");
      return;
    }
    pushLog(
      state,
      "place",
      `recuperate added × ${clip.toFixed(m.sizeDecimals)} onto BUY ${bunch.price.toFixed(m.priceDecimals)} — cool ${cool.toFixed(m.priceDecimals)} is not below the sell ${soldAt.toFixed(m.priceDecimals)}`,
      { side: "buy", price: bunch.price, qty: merged, hold: true },
    );
    return;
  }
  const px = downLevel(soldAt, state.factor, m.priceDecimals);
  if (!meetsExchangeMins(state, clip, px)) {
    pushLog(state, "impulse", "recuperate one-lvl skipped — qty below min");
    return;
  }
  if (!recuperatePlace(state, px, clip, "one lvl bunch below the sell")) {
    pushLog(state, "impulse", "one lvl bunch below the sell not placed");
    return;
  }
  noteGridFill(state, px, "buy", state.now);
  pushLog(
    state,
    "place",
    `one lvl BUY ${px.toFixed(m.priceDecimals)} × ${clip.toFixed(m.sizeDecimals)} — cool ${cool.toFixed(m.priceDecimals)} was not below the sell ${soldAt.toFixed(m.priceDecimals)}, no bunch under the start`,
    { side: "buy", price: px, qty: clip, hold: true },
  );
}

function maybePlaceCapRelief(state: EngineState) {
  if (!state.config.armed || !isAccumulate(state) || state.impulse !== "sell") return;
  if (state.plusPack) return;
  if (state.position.size <= 0) return;
  // A fat card is not force-sold. The user rebalances. Only an open relief keeps following the mark.
  if (!state.relief) return;
  let replacing = false;
  if (state.relief) {
    const sold = state.relief.baselinePos - state.position.size;
    const leftBehind =
      reliefStillOpen(state) && stepsAway(state.mark, state.relief.price, state.factor) > 1;
    if (leftBehind) {
      const price = state.relief.price;
      for (const order of [...state.orders]) {
        if (order.side === "sell" && sameRung(order.price, price, state.factor)) {
          dropOrder(state, order, "cap-relief left the mark");
        }
      }
      state.orders = state.orders.filter((o) => !(o.side === "sell" && sameRung(o.price, price, state.factor)));
      state.relief = null;
      replacing = true;
    } else if (!reliefStillOpen(state) && sold <= 1e-12) state.relief = null;
    else return;
  }
  if (!replacing && underTotalCap(state)) return;
  const m = state.config.market;
  const price = roundPrice(state.mark, m.priceDecimals);
  let qty = baseQty(price, state.config.orderNotional, m.sizeDecimals);
  qty = liftQtyToMins(state, qty, price);
  qty = roundQty(Math.min(qty, state.position.size), m.sizeDecimals);
  if (!meetsExchangeMins(state, qty, price)) {
    pushLog(state, "impulse", "cap-relief skip — 1× ticket below Lighter min");
    return;
  }
  const baseline = state.position.size;
  if (
    !placeLimit(state, "sell", price, "cap-relief 1× ticket", {
      qty,
      reduceOnly: true,
      allowExtra: true,
      allowImpulse: true,
      holdUntilFill: true,
    })
  ) {
    return;
  }
  const placed = state.orders[state.orders.length - 1];
  state.relief = { qty: placed?.qty ?? qty, baselinePos: baseline, price };
  pushLog(
    state,
    "impulse",
    `cap-relief SELL ${price.toFixed(m.priceDecimals)} × ${(placed?.qty ?? qty).toFixed(m.sizeDecimals)} — 1× $${state.config.orderNotional} reduce-only, buy this qty back on cool/flip`,
  );
}

function noteCoolAnchor(state: EngineState) {
  if (state.lastFillPrice && state.lastFillPrice > 0) return;
  const px = roundPrice(state.mark, state.config.market.priceDecimals);
  if (!(px > 0)) return;
  setCenter(state, px);
}

function restOffCross(state: EngineState, side: Side): number {
  const dec = state.config.market.priceDecimals;
  const tick = 10 ** -dec;
  const raw = side === "sell" ? state.mark + tick : Math.max(tick, state.mark - tick);
  return roundPrice(raw, dec);
}

/** One spacing percent of price. Not the 0.08-step identity window. */
function withinSpacingPct(state: EngineState, a: number, b: number): boolean {
  const lo = Math.min(a, b);
  if (!(lo > 0) || !(a > 0) || !(b > 0)) return false;
  return (Math.abs(a - b) / lo) * 100 <= state.spacingPct + 1e-9;
}

function sameSideHolds(state: EngineState, side: Side): { price: number; qty: number }[] {
  const out: { price: number; qty: number }[] = [];
  for (const ticket of state.openHolds) {
    if (ticket.side !== side || !(ticket.qty > 0) || !(ticket.price > 0)) continue;
    out.push({ price: ticket.price, qty: ticket.qty });
  }
  for (const order of state.orders) {
    if (!isMineOrder(order) || !isHoldOrder(order) || order.impulseProbe) continue;
    if (order.side !== side || !(order.qty > 0)) continue;
    if (out.some((hit) => sameRung(hit.price, order.price, state.factor))) continue;
    out.push({ price: order.price, qty: order.qty });
  }
  return out;
}

/** Buy rests below the mark. Sell rests above it. The other side is before the market. */
function restsBeyondMarket(side: Side, price: number, mark: number): boolean {
  if (!(price > 0) || !(mark > 0)) return false;
  return side === "buy" ? price < mark - 1e-12 : price > mark + 1e-12;
}

/** Within one level: sum, same side only. A bunch left 5 levels out is not summed until the mark is within 2. */
function mergeNearBunch(
  state: EngineState,
  side: Side,
  freshPrice: number,
  freshQty: number,
): { price: number; qty: number; summed: boolean; ranPast: boolean; atFarther: boolean } {
  const holds = sameSideHolds(state, side);
  const near = holds.filter((old) => withinSpacingPct(state, old.price, freshPrice));
  const traded = holds.filter(
    (old) =>
      !near.includes(old) &&
      !shouldLeaveBunch(state, side, old.price) &&
      !withinSpacingPct(state, old.price, state.mark) &&
      tradedThisLeg(state, side, old.price, state.mark),
  );
  let price = freshPrice;
  let qty = freshQty;
  for (const old of near) {
    qty += old.qty;
    if (tradedThisLeg(state, side, old.price, state.mark)) continue;
    if (!restsBeyondMarket(side, old.price, state.mark)) continue;
    if (Math.abs(old.price - state.mark) > Math.abs(price - state.mark) + 1e-12) price = old.price;
  }
  for (const old of traded) qty += old.qty;
  return {
    price: roundPrice(price, state.config.market.priceDecimals),
    qty,
    summed: near.length + traded.length > 0,
    ranPast: traded.length > 0,
    atFarther: Math.abs(price - freshPrice) > 1e-9,
  };
}

/** Cancel a same-side bunch only when this end replaces it. Anything else stays, so it is not cancelled and placed again. */
function dropOtherBotOrders(state: EngineState, why: string, endPrice: number, keep?: GridOrder, side?: Side) {
  for (const order of [...state.orders]) {
    if (!isMineOrder(order) || !isHoldOrder(order)) continue;
    if (side && order.side !== side) continue;
    if (keep && order.id === keep.id) continue;
    if (shouldLeaveBunch(state, order.side, order.price)) continue;
    const replaced =
      withinSpacingPct(state, order.price, endPrice) ||
      tradedThisLeg(state, order.side, order.price, endPrice);
    if (!replaced) continue;
    takeOff(state, order, why);
  }
  state.openHolds = state.openHolds.filter(
    (t) =>
      (side != null && t.side !== side) ||
      (keep != null && t.side === keep.side && sameRung(t.price, keep.price, state.factor)) ||
      state.orders.some((o) => isHoldOrder(o) && o.side === t.side && sameRung(o.price, t.price, state.factor)),
  );
  for (const ticket of state.openHolds) {
    if (side && ticket.side !== side) continue;
    ticket.parked = false;
  }
}

function releaseRelief(state: EngineState, why: string): boolean {
  const recuperate = pullRelief(state);
  if (!(recuperate && state.config.armed && state.mark > 0)) return false;
  cancelBotLeftovers(state, why);
  placeRecuperate(state, recuperate.qty, recuperate.price);
  state.campaignBunched = true;
  return true;
}

function snapshotHolds(state: EngineState): OpenHold[] {
  const out: OpenHold[] = state.openHolds.map((t) => ({ ...t }));
  for (const order of state.orders) {
    if (!isMineOrder(order) || !isHoldOrder(order) || order.impulseProbe) continue;
    if (!(order.qty > 0) || !(order.price > 0)) continue;
    if (out.some((t) => t.side === order.side && sameRung(t.price, order.price, state.factor))) continue;
    out.push({ side: order.side, price: order.price, qty: order.qty });
  }
  return out;
}

/** Result of the leg. Ended up trades sells. Ended down trades buys. A buy at or above the mark fills immediately, so it is already traded and cannot be put back. A sell at or below the mark is the same. */
function tradedThisLeg(state: EngineState, side: Side, price: number, mark: number): boolean {
  return tradedThroughOrder(side, price, state.impulseLegOrigin, state.impulseTurn, mark);
}

function tradedThroughOrder(
  side: Side,
  price: number,
  origin: number | null,
  extreme: number | null,
  mark: number,
): boolean {
  if (!(price > 0)) return false;
  if (mark > 0 && !restsBeyondMarket(side, price, mark)) return true;
  if (!(extreme != null && extreme > 0)) return false;
  const start = origin != null && origin > 0 ? origin : extreme;
  const lo = Math.min(start, extreme);
  const hi = Math.max(start, extreme);
  if (price < lo - 1e-9 || price > hi + 1e-9) return false;
  if (side === "buy") return extreme < start - 1e-12;
  return extreme > start + 1e-12;
}

/** A sell closes a long. A buy closes a short. */
function closesPosition(state: EngineState, side: Side): boolean {
  const size = state.position.size;
  return (size > 0 && side === "sell") || (size < 0 && side === "buy");
}

function closePnl(state: EngineState, side: Side, price: number, qty: number): number {
  const entry = state.position.entry;
  const closeQty = Math.min(qty, Math.abs(state.position.size));
  return (side === "buy" ? entry - price : price - entry) * closeQty;
}

/** A sell closes a long. A buy closes a short. An accumulate book never opens a sell. */
function closingReduce(state: EngineState, side: Side): boolean {
  return closesPosition(state, side) || (isAccumulate(state) && side === "sell");
}

/** A reducing close cannot be bigger than the position. */
function sizedQty(state: EngineState, side: Side, qty: number): number {
  const capped = closingReduce(state, side) ? Math.min(qty, Math.abs(state.position.size)) : qty;
  return roundQty(capped, state.config.market.sizeDecimals);
}

/** Same side the leg took is not put back. The other side is put back on its own side. */
function putBackUnreached(state: EngineState, saved: OpenHold[], endPrice: number, freshSide: Side): void {
  const m = state.config.market;
  for (const ticket of saved) {
    const same = ticket.side === freshSide;
    if (same && tradedThisLeg(state, ticket.side, ticket.price, endPrice)) continue;
    if (same && (!(endPrice > 0) || withinSpacingPct(state, ticket.price, endPrice))) continue;
    if (state.orders.some((o) => o.side === ticket.side && sameRung(o.price, ticket.price, state.factor))) continue;
    const reducing = closingReduce(state, ticket.side);
    const qty = sizedQty(state, ticket.side, ticket.qty);
    const price = roundPrice(ticket.price, m.priceDecimals);
    if (!(qty > 0) || !meetsExchangeMins(state, qty, price)) {
      pushLog(state, "impulse", `unreached ${ticket.side.toUpperCase()} ${price.toFixed(m.priceDecimals)} not restored — below min`);
      continue;
    }
    placeLimit(state, ticket.side, price, "restore unreached bunch", bunchPlace(qty, Boolean(ticket.reduceOnly) || reducing));
  }
}

/** Up-leg keeps buy. Down-leg keeps sell. No leg: nothing is singled out. */
function keptSide(state: EngineState): Side | null {
  if (state.impulse === "buy") return "buy";
  if (state.impulse === "sell") return "sell";
  return null;
}

/** The side a live impulse keeps. A finished leg puts both sides back. */
function wantedGridSide(state: EngineState, side: Side): boolean {
  const kept = keptSide(state);
  return kept == null || side === kept;
}

/** Longs always buy. Shorts always sell. The other side only while a position is open. A live leg still keeps only its own side. */
function pairSide(state: EngineState, side: Side): boolean {
  const allowed = entrySide(state) === side || !isFlat(state);
  return allowed && wantedGridSide(state, side);
}

/** The ±1 that is allowed to rest around this center. Take-profit side is 1.1. */
function restingPair(
  state: EngineState,
  anchor: number,
): { buy: number; sell: number; keepBuy: boolean; keepSell: boolean } | null {
  const px = roundPrice(anchor, state.config.market.priceDecimals);
  if (!(px > 0)) return null;
  const { buy, sell } = levelsFromAnchor(px, state.config.market, state.factor);
  return {
    buy,
    sell,
    keepBuy: pairSide(state, "buy") && restsBeyondMarket("buy", buy, state.mark),
    keepSell: pairSide(state, "sell") && restsBeyondMarket("sell", sell, state.mark),
  };
}

/** An impulse keeps every unfilled bunch on its own side. */
function legKeepsBunch(state: EngineState, side: Side): boolean {
  return keptSide(state) === side;
}

function restorePairAround(state: EngineState, anchor: number): void {
  const px = roundPrice(anchor, state.config.market.priceDecimals);
  if (!(px > 0)) return;
  setCenter(state, px);
  const pair = restingPair(state, px);
  if (!pair) return;
  for (const side of ["buy", "sell"] as const) {
    const price = side === "buy" ? pair.buy : pair.sell;
    const keep = side === "buy" ? pair.keepBuy : pair.keepSell;
    if (!keep || hasNear(state, price, side)) continue;
    placeLimit(state, side, price, "restore ±1", {
      reduceOnly: closingReduce(state, side),
      allowStackedHold: true,
      allowImpulse: true,
    });
  }
}

/** A ±1 fill replaces the level the next bunch is counted from. A bunch fill does not.
 *  While a leg is running only the side that leg kept counts. Once the leg is over, the fade fill still counts. */
function noteLegKeptFill(state: EngineState, order: GridOrder | undefined, side: Side, price: number): void {
  if (!order || isHoldOrder(order) || isPlusPackOrder(state, order) || !(price > 0)) return;
  if (!wantedGridSide(state, side)) return;
  state.legGridFill = price;
  state.lastBunchPrice = price;
}

/** Next bunch: the ±1 that filled on this leg, else the integer level last stored, else the last fill. */
function countLegOrigin(state: EngineState): number | null {
  if (state.legGridFill != null && state.legGridFill > 0) return state.legGridFill;
  if (state.lastBunchPrice != null && state.lastBunchPrice > 0) return state.lastBunchPrice;
  return fillAnchor(state) ?? state.impulseOrigin ?? state.campaignOrigin;
}

function unfilledSwitchLevel(state: EngineState): number | null {
  for (const ticket of state.openHolds) {
    if (ticket.switchLevel != null && ticket.switchLevel > 0 && ticket.qty > 0) return ticket.switchLevel;
  }
  return null;
}

/** The latest switch bunch is the only unfilled bunch that counts. A real fill replaces it. */
function markSwitchBunch(state: EngineState, side: Side, price: number, level: number): void {
  if (!(level > 0)) return;
  const order = liveHold(state, side, price);
  const ticket = order
    ? rememberOpenHold(state, order)
    : holdTicket(state, side, price);
  for (const hold of state.openHolds) hold.switchLevel = ticket && hold === ticket ? level : undefined;
  state.lastBunchPrice = level;
}

/** The unfilled switch bunch counts as the fill, including its side. */
function noteUnfilledSwitchFill(state: EngineState): void {
  const level = openSwitchLevel(state);
  if (level == null) return;
  const ticket = state.openHolds.find(
    (t) => t.switchLevel != null && t.switchLevel > 0 && sameRung(t.switchLevel, level, state.factor),
  );
  if (!ticket) return;
  noteGridFill(state, level, ticket.side, state.now);
}

/** The unfilled switch bunch still counts only while nothing newer replaced its level. */
function openSwitchLevel(state: EngineState): number | null {
  const level = unfilledSwitchLevel(state);
  if (!(level != null && level > 0) || !(state.lastBunchPrice != null && state.lastBunchPrice > 0)) return null;
  return sameRung(state.lastBunchPrice, level, state.factor) ? level : null;
}

/** Where the ±1 goes back. A ±1 that filled this leg is the center — do not restore that order.
 *  No full level: the last real fill. A full level with no ±1 fill: the integer level the leg cleared. */
function impulseRestoreAnchor(
  state: EngineState,
  origin: number | null,
  passed: number,
  upLeg: boolean,
  tickets: number,
  tag: "cool" | "switch",
): number | null {
  if (state.legGridFill != null && state.legGridFill > 0) return state.legGridFill;
  if (tickets < 1) {
    if (tag === "switch") {
      const level = openSwitchLevel(state);
      if (level != null) return level;
    }
    const fill = fillAnchor(state);
    if (fill != null && fill > 0) return fill;
    return origin != null && origin > 0 ? origin : null;
  }
  if (!(origin != null && origin > 0)) return null;
  return legPrice(origin, passed, upLeg, state.factor, state.config.market.priceDecimals);
}

function dropLeftoverGrid(state: EngineState, anchor: number | null): void {
  const pair = anchor != null ? restingPair(state, anchor) : null;
  for (const order of [...state.orders]) {
    if (!isMineOrder(order) || isHoldOrder(order) || isPlusPackOrder(state, order)) continue;
    const keep =
      pair != null &&
      ((pair.keepBuy && order.side === "buy" && sameRung(order.price, pair.buy, state.factor)) ||
        (pair.keepSell && order.side === "sell" && sameRung(order.price, pair.sell, state.factor)));
    if (keep) continue;
    takeOff(state, order, "impulse end — leftover ±1");
  }
}

function placeImpulseBunch(state: EngineState, side: Side, tag: "cool" | "switch"): void {
  const saved = snapshotHolds(state);
  const end = state.mark;
  const acc = isAccumulate(state);
  const m = state.config.market;
  const why = tag === "cool" ? "cool replace" : "switch replace";
  const fresh = restOffCross(state, side);
  const origin = state.impulseLegOrigin ?? state.campaignOrigin;
  const endPx = state.mark > 0 ? state.mark : 0;
  const upLeg = side === "sell";
  const passed = origin != null && origin > 0 && endPx > 0 ? levelsPassed(origin, endPx, state.factor) : 1;
  const tickets = Math.max(0, passed);
  const gridAnchor = impulseRestoreAnchor(state, origin, passed, upLeg, tickets, tag);
  // The unfilled kept ±1 comes off, unless it is already the ±1 this end puts back.
  dropLeftoverGrid(state, gridAnchor);
  const giveBack = () => {
    dropOtherBotOrders(state, why, end, undefined, side);
    putBackUnreached(state, saved, end, side);
  };
  const putGridBack = () => {
    if (gridAnchor != null && gridAnchor > 0) restorePairAround(state, gridAnchor);
  };
  const booked = (bunchPrice: number) => {
    putBackUnreached(state, saved, end, side);
    putGridBack();
    if (tag === "switch" && gridAnchor != null) markSwitchBunch(state, side, bunchPrice, gridAnchor);
    state.campaignBunched = true;
  };
  const stop = (message: string) => {
    giveBack();
    noteCoolAnchor(state);
    putGridBack();
    pushLog(state, "impulse", message);
  };
  if (isFlat(state) && side !== entrySide(state)) {
    stop(`${tag} skip ${side} — flat, prefer ${m.prefer}`);
    return;
  }
  if (acc && side === "sell" && (isFlat(state) || state.position.size <= 0)) {
    stop(`${tag} sell skipped — no shorts`);
    return;
  }
  if (acc && side === "buy" && !underTotalCap(state, state.config.orderNotional)) {
    putBackUnreached(state, saved, end, side);
    state.openHolds = state.openHolds.filter(
      (t) => !t.parked || !state.orders.some((o) => o.side === t.side && sameRung(o.price, t.price, state.factor)),
    );
    noteCoolAnchor(state);
    putGridBack();
    pushLog(state, "impulse", `${tag} buy bunch skipped — total full`);
    return;
  }
  if (tickets < 1) {
    // Do not cancel the bunch and do not cancel a ±1 that is already on its rung.
    if (tag === "switch") noteUnfilledSwitchFill(state);
    putGridBack();
    state.campaignBunched = true;
    const counted = tag === "switch" && openSwitchLevel(state) != null;
    pushLog(
      state,
      "impulse",
      counted
        ? `${tag} did not move a full level — unfilled bunch level counts as filled`
        : `${tag} did not move a full level — restore ±1, no bunch`,
    );
    return;
  }
  const usd = tickets * state.config.orderNotional;
  const freshQty = liftQtyToMins(state, baseQty(fresh, usd, m.sizeDecimals), fresh);
  const merged = mergeNearBunch(state, side, fresh, freshQty);
  const price = merged.price;
  const reducing = closingReduce(state, side);
  const qty = sizedQty(state, side, merged.qty);
  if (!(qty > 0) || !meetsExchangeMins(state, qty, price)) {
    giveBack();
    putGridBack();
    pushLog(state, "impulse", `${tag} bunch skipped — below min`);
    return;
  }
  const existing = liveHold(state, side, price);
  if (existing && Math.abs(existing.qty - qty) <= Math.max(1e-9, qty * 0.02)) {
    const ticket = holdTicket(state, side, existing.price);
    if (ticket) ticket.parked = false;
    dropOtherBotOrders(state, why, end, existing, side);
    booked(existing.price);
    pushLog(
      state,
      "impulse",
      `${tag} bunch stays ${side.toUpperCase()} ${existing.price.toFixed(m.priceDecimals)} — same order`,
    );
    return;
  }
  dropOtherBotOrders(state, why, end, undefined, side);
  const placeWhy = tag === "cool" ? "impulse-cool bunch @ mark" : "impulse-switch bunch @ mark";
  if (
    !placeLimit(state, side, price, placeWhy, bunchPlace(qty, reducing))
  ) {
    putBackUnreached(state, saved, end, side);
    noteCoolAnchor(state);
    putGridBack();
    pushLog(state, "impulse", `${tag} bunch not placed — anchor follows the mark`);
    return;
  }
  booked(price);
  if (acc) ratchetHighest(state, price, `${tag} bunch placed`);
  const where = merged.ranPast
    ? "new bunch, size from the bunch price traded through"
    : merged.atFarther
      ? "farther bunch, past the market"
      : merged.summed
        ? "market, closer or before-market bunch added"
        : tag === "cool"
          ? "cool mark"
          : "switch mark";
  pushLog(
    state,
    "place",
    `impulse ${tag} LIMIT ${side.toUpperCase()} ${price.toFixed(m.priceDecimals)} × ${qty.toFixed(m.sizeDecimals)} @ ${where}`,
    { side, price, qty, hold: true },
  );
}

function impulseCoolCatch(state: EngineState): void {
  if (!state.impulseJustCooled) return;
  state.impulseJustCooled = false;
  const cooledFrom = state.impulseCooledFrom;
  state.impulseCooledFrom = null;
  resetStall(state);
  const origin = state.campaignOrigin ?? state.impulseOrigin ?? fillAnchor(state);
  const extreme = state.impulseExtreme ?? state.campaignExtreme ?? state.mark;
  state.impulseOrigin = null;
  state.impulseExtreme = null;
  if (releaseRelief(state, "impulse cool leftovers") && state.orders.some((o) => isHoldOrder(o))) return;
  if (!state.config.armed || !(state.mark > 0)) return;
  if (isAccumulate(state) && extreme > 0) ratchetHighest(state, extreme, "cool new high");
  const side: Side =
    cooledFrom === "buy" || cooledFrom === "sell"
      ? otherSide(cooledFrom)
      : state.mark > (origin ?? state.mark)
        ? "sell"
        : "buy";
  placeImpulseBunch(state, side, "cool");
}

function impulseSwitchCatch(state: EngineState): void {
  const from = state.impulseCooledFrom;
  state.impulseCooledFrom = null;
  if (!state.config.armed || !(state.mark > 0)) return;
  if (releaseRelief(state, "impulse switch leftovers") && state.orders.some((o) => isHoldOrder(o))) return;
  const side: Side = from === "buy" || from === "sell" ? otherSide(from) : "sell";
  placeImpulseBunch(state, side, "switch");
}

/** A buy below the mark, or a sell above it, that is 5 levels out. It stays until the mark is within 2. */
function shouldLeaveBunch(state: EngineState, side: Side, price: number): boolean {
  if (!restsBeyondMarket(side, price, state.mark)) return false;
  const steps = stepsAway(price, state.mark, state.factor);
  if (steps >= 5) return true;
  const ticket = holdTicket(state, side, price);
  return Boolean(ticket?.leave) && steps > 2;
}

function crossedBunch(state: EngineState, side: Side, price: number): boolean {
  const origin = state.impulseLegOrigin ?? state.campaignOrigin ?? state.impulseOrigin;
  const extreme = state.impulseTurn ?? state.impulseExtreme ?? state.campaignExtreme;
  return tradedThroughOrder(side, price, origin, extreme, state.mark);
}

/** A bunch left at 5 levels has come inside 2 and was not traded through. This start leaves it. */
function insideLeftBunch(state: EngineState, order: GridOrder): boolean {
  const ticket = holdTicket(state, order.side, order.price);
  if (!ticket?.leave) return false;
  const steps = stepsAway(order.price, state.mark, state.factor);
  return steps <= 2 && restsBeyondMarket(order.side, order.price, state.mark) && !crossedBunch(state, order.side, order.price);
}

function pullHold(state: EngineState, order: GridOrder, why: string): void {
  suppressPendingPlace(state, order);
  state.orders = state.orders.filter((o) => o.id !== order.id);
  state.holdIds = state.holdIds.filter((id) => id !== order.id);
  emitCancel(state, order, why);
  closeOrderRecord(state, order, "canceled");
}

function cancelHoldOrder(state: EngineState, order: GridOrder, why: string): void {
  pullHold(state, order, why);
  pushLog(
    state,
    "clean",
    `clean ${order.side.toUpperCase()} ${order.price.toFixed(state.config.market.priceDecimals)} — ${why}`,
  );
}

/** Mark is within 2 levels of a bunch that was left out at 5. Crossed size joins the closer same-side bunch. Not crossed stays where it was. */
function foldCloseCrossed(state: EngineState): void {
  if (!state.config.armed || !(state.mark > 0)) return;
  for (const side of ["buy", "sell"] as const) {
    const mine = state.orders.filter((o) => isMineOrder(o) && isHoldOrder(o) && o.side === side);
    for (const order of [...mine]) {
      const ticket = holdTicket(state, side, order.price);
      if (!ticket?.leave) continue;
      const steps = stepsAway(order.price, state.mark, state.factor);
      const crossed = !restsBeyondMarket(side, order.price, state.mark) || crossedBunch(state, side, order.price);
      if (!crossed) {
        if (steps <= 2) {
          ticket.leave = false;
          ticket.parked = false;
        }
        continue;
      }
      if (steps > 2 && restsBeyondMarket(side, order.price, state.mark)) continue;
      const closer = mine
        .filter((o) => o.id !== order.id && state.orders.some((live) => live.id === o.id))
        .filter((o) => stepsAway(o.price, state.mark, state.factor) + 1e-9 < steps)
        .sort(
          (a, b) =>
            stepsAway(a.price, state.mark, state.factor) - stepsAway(b.price, state.mark, state.factor),
        )[0];
      if (!closer || !state.orders.some((o) => o.id === closer.id)) {
        ticket.parked = true;
        ticket.leave = false;
        cancelHoldOrder(state, order, "price crossed the bunch — sum on the next bunch");
        continue;
      }
      const reducing = closingReduce(state, side);
      const qty = sizedQty(state, side, closer.qty + order.qty);
      const price = closer.price;
      cancelHoldOrder(state, order, "crossed bunch summed");
      forgetOpenHold(state, order);
      cancelHoldOrder(state, closer, "crossed bunch summed");
      const placed = placeLimit(state, side, price, "sum crossed bunch", bunchPlace(qty, reducing));
      if (!placed) {
        placeLimit(state, side, price, "sum crossed bunch", bunchPlace(closer.qty, reducing));
      }
    }
  }
}

/** Impulse start. The leg keeps its own bunches. The other side stays only at 5 levels or more. A nearer bunch on the other side comes off until the leg ends. */
function parkLiveHolds(state: EngineState) {
  for (const order of [...state.orders]) {
    if (!isMineOrder(order) || !isHoldOrder(order)) continue;
    if (legKeepsBunch(state, order.side)) {
      const kept = rememberOpenHold(state, order);
      kept.parked = false;
      kept.leave = false;
      continue;
    }
    if (shouldLeaveBunch(state, order.side, order.price)) {
      const ticket = rememberOpenHold(state, order);
      ticket.parked = false;
      ticket.leave = true;
      continue;
    }
    const ticket = rememberOpenHold(state, order);
    if (insideLeftBunch(state, order)) {
      ticket.parked = false;
      ticket.leave = false;
      continue;
    }
    ticket.leave = false;
    ticket.parked = true;
    ticket.triedAt = state.now;
    pullHold(state, order, "impulse park");
    pushLog(
      state,
      "clean",
      `park ${order.side.toUpperCase()} ${order.price.toFixed(state.config.market.priceDecimals)} — impulse, put back on cool or switch`,
    );
  }
  for (const ticket of state.openHolds) {
    const live = state.orders.some(
      (o) => isHoldOrder(o) && o.side === ticket.side && sameRung(o.price, ticket.price, state.factor),
    );
    if (live) ticket.parked = false;
  }
}

/** Up-leg keeps the buy under the mark. Down-leg keeps the sell above it. The other ±1 comes off only after the leg clears one full level. Before that, canceling it just makes the cool place the same order again. */
function clearKnife(state: EngineState) {
  const keepSide = keptSide(state);
  if (!keepSide) return;
  const origin = countLegOrigin(state);
  const end = state.impulseExtreme != null && state.impulseExtreme > 0 ? state.impulseExtreme : state.mark;
  if (!(origin != null && origin > 0) || !(end > 0) || levelsPassed(origin, end, state.factor) < 1) return;
  const keepers = state.orders.filter(
    (o) =>
      isMineOrder(o) &&
      !isHoldOrder(o) &&
      !isPlusPackOrder(state, o) &&
      o.side === keepSide &&
      restsBeyondMarket(keepSide, o.price, state.mark),
  );
  keepers.sort((a, b) => Math.abs(a.price - state.mark) - Math.abs(b.price - state.mark));
  const keep = keepers[0];
  for (const order of [...state.orders]) {
    if (!isMineOrder(order) || isHoldOrder(order)) continue;
    const packSellOnKnife = state.impulse === "buy" && order.side === "sell" && isPlusPackOrder(state, order);
    const packBuyOnLegUp =
      state.impulse === "buy" && order.side === "buy" && isPlusPackOrder(state, order) && !state.plusPack?.bought;
    if (isPlusPackOrder(state, order) && !packSellOnKnife && !packBuyOnLegUp) continue;
    if (keep && order.id === keep.id) continue;
    suppressPendingPlace(state, order);
    takeOff(state, order, "impulse — off the knife");
  }
}

function cleanPackExtras(state: EngineState) {
  const pack = state.plusPack;
  if (!isAccumulate(state) || !pack || !(state.mark > 0)) return;
  const packLive = state.orders.some((o) => isMineOrder(o) && isPlusPackOrder(state, o));
  if (!packLive) return;
  const targets = accumulateTargets(state);
  const drop: GridOrder[] = [];
  const packKept = { buy: false, sell: false };
  const gridKept = { buy: false, sell: false };
  for (const order of state.orders) {
    if (!isMineOrder(order)) continue;
    if (isHoldOrder(order)) continue;
    if (isPlusPackOrder(state, order)) {
      if (packKept[order.side]) drop.push(order);
      else packKept[order.side] = true;
      continue;
    }
    const onTarget = targets.some((t) => t.side === order.side && sameRung(t.price, order.price, state.factor));
    if (onTarget && !gridKept[order.side]) {
      gridKept[order.side] = true;
      continue;
    }
    drop.push(order);
  }
  if (drop.length === 0) return;
  for (const order of drop) {
    suppressPendingPlace(state, order);
    dropOrder(state, order, "extra after tickets");
  }
  const ids = new Set(drop.map((o) => o.id));
  state.orders = state.orders.filter((o) => !ids.has(o.id));
  pushLog(
    state,
    "clean",
    `extras ${drop.length} on ${state.config.market.symbol} — ticket stays, bunches stay`,
  );
}

/** Paper fills are seen here. Live fills were ingested before this cycle. */
function recordFills(state: EngineState): void {
  if (state.accountSource === "live") return;
  const fills = detectFills(state);
  for (const fill of fills) {
    applyFill(state, fill);
    state.fillsThisCycle.push(fill);
  }
}

/** One grid order per side, and one pack order per side. Bunches stay. */
function trimExtras(state: EngineState): void {
  if (!isAccumulate(state)) return;
  keepOnePerSide(state);
  cleanPackExtras(state);
}

/** Idle only. Drop what is not the pair. A book that ran too far against itself waits for a fill. */
function ranAdverse(state: EngineState, anchor: number): "long" | "short" | null {
  const steps = state.config.market.adverseSteps;
  const current = bias(state);
  if (current === "short" && adverseAgainstShort(anchor, state.mark, state.factor, steps)) return "short";
  if (current === "long" && adverseAgainstLong(anchor, state.mark, state.factor, steps)) return "long";
  return null;
}

function clearOffPair(state: EngineState): boolean {
  const anchor = fillAnchor(state);
  if (isAccumulate(state) && anchor) {
    cleanInvalid(state);
    return false;
  }
  const against = anchor ? ranAdverse(state, anchor) : null;
  if (against) {
    recenter(state, `adverse ≥ ${state.config.market.adverseSteps} steps against ${against}`);
    return true;
  }
  if (anchor) cleanInvalid(state);
  return false;
}

/** One poll, one owner.
 *  1. Impulse starts — the leg keeps its own bunches. A nearer bunch on the other side is parked. One ±1 stays: up keeps the buy, down keeps the sell.
 *  2. Impulse ends — that step places the bunch and the ±1, then stops.
 *  3. Impulse still running — the knife is the book. The pack may move. No new ±1.
 *  4. Idle — fills, then the cancels, then one place for what is missing.
 */
function notePartialShrink(state: EngineState, prev: GridOrder[], liveOpen: GridOrder[], posDelta: number): void {
  for (const live of liveOpen) {
    const was = prev.find((o) => o.id === live.id);
    if (!was || !isMineOrder(was) || isHoldOrder(was) || was.partialHedge) continue;
    if (!(was.qty > live.qty + 1e-9)) continue;
    if (!movedWith(was.side, posDelta, 1e-6)) continue;
    if (state.partialClip && state.partialClip.id !== was.id) continue;
    const got = was.qty - live.qty;
    const clip = state.partialClip ?? {
      id: was.id,
      side: was.side,
      price: was.price,
      filledQty: 0,
      filledUsd: 0,
      hedgeId: null,
    };
    clip.filledQty += got;
    clip.filledUsd += got * was.price;
    state.partialClip = clip;
    state.unackedPosDelta -= was.side === "buy" ? got : -got;
  }
}

function workPartial(state: EngineState): void {
  const clip = state.partialClip;
  if (!clip || !state.config.armed) return;
  const source = state.orders.find((o) => o.id === clip.id);
  const hedge = clip.hedgeId ? state.orders.find((o) => o.id === clip.hedgeId || (o.partialHedge && o.id === clip.hedgeId)) : undefined;
  const hedgeOrder = hedge ?? state.orders.find((o) => o.partialHedge);
  if (hedgeOrder && clip.hedgeId !== hedgeOrder.id) clip.hedgeId = hedgeOrder.id;
  const sourceFilled = state.fillsThisCycle.some((f) => f.orderId === clip.id);
  const hedgeFilled = clip.hedgeId != null && state.fillsThisCycle.some((f) => f.orderId === clip.hedgeId);
  if (sourceFilled) {
    if (hedgeOrder) takeOff(state, hedgeOrder, "partial filled — full ±1");
    state.partialClip = null;
    return;
  }
  if (hedgeFilled) {
    if (source) takeOff(state, source, "partial opposite filled — restore ±1");
    state.partialClip = null;
    return;
  }
  const waiting = (id: string) => (goneWaiting.get(state) ?? []).some((o) => o.id === id);
  if (!source && !waiting(clip.id)) {
    if (hedgeOrder) takeOff(state, hedgeOrder, "partial gone");
    state.partialClip = null;
    return;
  }
  if (!hedgeOrder && clip.hedgeId && !waiting(clip.hedgeId)) clip.hedgeId = null;
  if (clip.hedgeId || hedgeOrder) return;
  if (clip.filledUsd + 1e-9 < 12) return;
  const anchor = fillAnchor(state);
  if (!(anchor != null && anchor > 0) || !source) return;
  const side: Side = clip.side === "buy" ? "sell" : "buy";
  const qty = roundQty(clip.filledQty, state.config.market.sizeDecimals);
  if (!meetsExchangeMins(state, qty, anchor)) return;
  const placed = placeLimit(state, side, anchor, "partial opposite", {
    qty,
    partialClip: true,
    notionalUsd: clip.filledUsd,
    reduceOnly: side === "sell",
  });
  if (!placed) return;
  const made = [...state.orders].reverse().find((o) => o.partialHedge && o.side === side);
  if (made) clip.hedgeId = made.id;
}

function runArmedCycle(state: EngineState) {
  workPartial(state);
  const started = state.impulseStarted;
  const switched = state.impulseSwitched;
  const cooled = state.impulseJustCooled;
  state.impulseStarted = false;
  state.impulseSwitched = false;

  applyUnderweightMark(state);
  if (started) parkLiveHolds(state);
  if (state.impulse !== "none") clearKnife(state);

  if (cooled || switched) {
    state.orderLeg = true;
    if (cooled) impulseCoolCatch(state);
    else impulseSwitchCatch(state);
    state.legGridFill = null;
    state.orderLeg = false;
    foldCloseCrossed(state);
    return;
  }

  recordFills(state);
  if (state.impulse !== "none") {
    if (state.impulse === "sell") maybePlaceCapRelief(state);
    followPack(state);
    trimExtras(state);
    return;
  }

  const waitFill = clearOffPair(state);
  trimExtras(state);
  if (!waitFill) maintainPair(state, "maintain ±1");
  foldCloseCrossed(state);
}

export function step(state: EngineState, input: StepInput): EngineState {
  state.fillsThisCycle = [];
  state.actions = [];
  state.orderEvents = [];
  state.now = input.now;
  if (input.mark > 0) {
    state.prevMark = state.mark > 0 ? state.mark : null;
    state.mark = input.mark;
    state.markHistory = [
      ...state.markHistory.slice(-(MARK_HISTORY_LIMIT - 1)),
      { t: input.now, p: input.mark },
    ];
  }

  if (input.live) ingestLive(state, input.live);
  else bookThisPoll.delete(state);

  lockFixedSpacing(state);
  updateImpulse(state, input);

  if (state.config.armed) runArmedCycle(state);
  else {
    state.impulseStarted = false;
    state.impulseSwitched = false;
    state.impulseJustCooled = false;
  }

  updateCadence(state);
  return state;
}

export function lowestOpenBuy(state: EngineState): number | null {
  const loggedBuys = state.orderLog.some((r) => r.status === "filled" && r.side === "buy" && r.qty > 0 && r.price > 0);
  const lots = (loggedBuys ? openBuyLots(state) : state.buyLots).filter((lot) => lot.qty > 1e-9);
  if (!lots.length) return null;
  return lots.reduce((low, lot) => Math.min(low, lot.price), Number.POSITIVE_INFINITY);
}

export function plusStatus(state: EngineState): string {
  if (state.plusPack) {
    const p = state.plusPack;
    return `${p.tickets} @ ${p.buyPrice} filled ${p.filled.toFixed(1)} sold ${p.sold}`;
  }
  if (!isAccumulate(state) || !(state.position.size > 0) || !(state.mark > 0)) return "off";
  if (underTotalCap(state, state.config.orderNotional)) return "grid";
  if (canSellInPlus(state)) return "can sell";
  if (plusTickets(state) < 1) return "total full";
  return "waiting";
}

export function snapshotPublic(state: EngineState) {
  const mark = state.mark;
  const m = state.config.market;
  const posN = positionNotional(state);
  const pend = pendingNotional(state);
  const eq = equity(state);
  const remaining = remainingCapacity(state);
  const levels = mark > 0 ? validLevels(state) : { sell: 0, buy: 0 };
  return {
    symbol: m.symbol,
    prefer: m.prefer,
    marketId: m.marketId,
    strategy: m.strategy,
    priceDecimals: m.priceDecimals,
    sizeDecimals: m.sizeDecimals,
    mark,
    equity: eq,
    remaining,
    positionNotional: posN,
    pendingNotional: pend,
    position: { ...state.position },
    realizedPnl: state.realizedPnl,
    unrealizedPnl:
      state.accountSource === "live"
        ? state.unrealizedPnl
        : state.position.size === 0
          ? 0
          : (mark - state.position.entry) * state.position.size,
    orders: state.orders.slice(),
    logs: state.logs,
    regime: state.regime,
    pauseNewOpens: state.pauseNewOpens,
    impulse: state.impulse,
    impulseDeltaPct: state.impulseDeltaPct,
    stallElapsedMs:
      (state.impulse === "buy" || state.impulse === "sell") && state.stallSince != null
        ? Math.max(0, state.now - state.stallSince)
        : (state.stallHeldMs ?? 0),
    stallLimitMs: state.config.market.coolStallMs,
    stallExtreme:
      state.stallHigh != null && state.stallHigh > 0
        ? state.stallHigh
        : state.stallHeldExtreme != null && state.stallHeldExtreme > 0
          ? state.stallHeldExtreme
          : null,
    plusTickets: state.plusPack?.tickets ?? 0,
    plusPrice: state.plusPack?.buyPrice ?? null,
    plusStatus: plusStatus(state),
    buyTickets: state.buyTickets,
    bunchTickets: state.bunchTickets,
    spacingPct: state.spacingPct,
    factor: state.factor,
    atrPct: state.atrPct,
    cycleMs: state.cycleMs,
    elevated: state.elevated,
    armed: state.config.armed,
    dynamicSpacing: state.config.dynamicSpacing,
    orderNotional: state.config.orderNotional,
    accountSource: state.accountSource,
    lastFillPrice: state.lastFillPrice,
    lastFillAt: state.lastFillAt,
    lastFillSide: state.lastFillSide,
    highestLvl: state.highestLvl,
    lowBuy: lowestOpenBuy(state),
    holdOrderIds: state.holdIds,
    buyCap: isAccumulate(state) ? buyCapUsd(state) : remaining,
    buyUsed: isAccumulate(state) ? buyUsedUsd(state) : posN,
    totalUsed: totalUsedUsd(state),
    totalCap: totalCapUsd(state),
    sleeve: isAccumulate(state) ? sleeveUsd(state) : 0,
    weight: m.weight ?? 0,
    bandLow: m.bandLow ?? 0,
    bandHigh: m.bandHigh ?? 0,
    posWeight: positionWeight(state),
    underweight: isUnderweight(state),
    levels,
    bias: bias(state),
    flat: isFlat(state),
    fillsThisCycle: state.fillsThisCycle,
    orderLog: [
      ...state.orderLog.filter((r) => r.status === "filled").slice(-400),
      ...state.orderLog.filter((r) => r.status === "canceled").slice(-400),
      ...state.orderLog.filter((r) => r.status === "open"),
    ],
    markHistory: state.markHistory,
    hourlyCandles: state.hourlyCandles,
    now: state.now,
  };
}

export type PublicSnapshot = ReturnType<typeof snapshotPublic>;
