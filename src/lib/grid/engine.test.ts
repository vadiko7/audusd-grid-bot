import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ANT, AUDUSD, BTC, ETH, GEV, MARKETS, NATGAS, SPCX, TSLA, XAU } from "./markets.ts";
import { DEFAULT_FACTOR, DEFAULT_SPACING_PCT, ORDER_NOTIONAL } from "./constants.ts";
import {
  createInitialState,
  equity,
  remainingCapacity,
  setArmed,
  setOrderNotional,
  snapshotPublic,
  step,
  buyCapUsd,
  buyUsedUsd,
  sleeveUsd,
  totalCapUsd,
  underTotalCap,
  validLevels,
  isUnderweight,
  positionWeight,
  restoreOrderLog,
} from "./engine.ts";
import { baseQty, downLevel, factorFromSpacing, levelsFromAnchor, roundPrice, upLevel } from "./math.ts";
import { classifyRegime, spacingFromAtr } from "./atr.ts";
import type { GridOrder } from "./types.ts";
import { nextImpulse, excursionImpulse } from "./impulse.ts";
import type { Candle, EngineState, LiveAccount, OrderRecord } from "./types.ts";

function pair(anchor: number, market: typeof AUDUSD = AUDUSD) {
  return levelsFromAnchor(anchor, market, market.defaultFactor);
}

function run(state: EngineState, mark: number, now: number, extras: { hourly?: Candle[]; minute?: Candle } = {}) {
  return step(state, {
    now,
    mark,
    hourlyCandles: extras.hourly,
    minuteCandle: extras.minute ?? null,
  });
}

function hourlyFromAtrPct(atrPct: number, mark: number, n = 16): Candle[] {
  const range = (atrPct / 100) * mark;
  const t0 = 1_000_000;
  const candles: Candle[] = [];
  let c = mark;
  for (let i = 0; i < n; i++) {
    const o = c;
    const h = o + range / 2;
    const l = o - range / 2;
    c = o;
    candles.push({ t: t0 + i * 3_600_000, o, h, l, c });
  }
  return candles;
}

function liveAccount(partial: Partial<LiveAccount> = {}): LiveAccount {
  return {
    accountIndex: 42,
    equity: 412.25,
    collateral: 400,
    available: 380,
    position: { size: 0, entry: 0 },
    positionNotional: 0,
    unrealizedPnl: 0,
    realizedPnl: 0,
    orders: [],
    foreignMargin: 0,
    ...partial,
  };
}

describe("geometry", () => {
  it("rounds base qty to 1 decimal from $25 notional", () => {
    assert.equal(baseQty(0.71575), 34.9);
    assert.equal(baseQty(0.71575, 50), 69.9);
  });

  it("builds ±1 geometric steps from 0.10% factor", () => {
    const p = 0.71575;
    assert.equal(upLevel(p, DEFAULT_FACTOR), roundPrice(p * 1.001));
    assert.equal(downLevel(p, DEFAULT_FACTOR), roundPrice(p / 1.001));
  });

  it("TP side is 1.1 entry steps (sell for longs, buy for shorts)", () => {
    const p = 0.71575;
    const aud = levelsFromAnchor(p, AUDUSD, AUDUSD.defaultFactor);
    assert.equal(aud.sell, roundPrice(p * 1.001));
    assert.equal(aud.buy, roundPrice(p / 1.001 ** 1.1));
    const gas = levelsFromAnchor(2.9, NATGAS, NATGAS.defaultFactor);
    assert.equal(gas.buy, roundPrice(2.9 / 1.0075, 4));
    assert.equal(gas.sell, roundPrice(2.9 * 1.0075 ** 1.1, 4));
    const spx = levelsFromAnchor(140, SPCX, SPCX.defaultFactor);
    assert.equal(spx.buy, roundPrice(140 / 1.005, 2));
    assert.equal(spx.sell, roundPrice(140 * 1.005 ** 1.1, 2));
  });

  it("every book uses the same proximity multiple of its own spacing", () => {
    for (const m of Object.values(MARKETS)) {
      if (m.strategy !== "accumulate") continue;
      assert.equal(m.proximityMult, 1.25, m.symbol);
      assert.equal(m.proximityMinPct, m.proximityMult * m.defaultSpacingPct, m.symbol);
      const clock = m.symbol === "ETH" || m.symbol === "BTC" || m.symbol === "XAU" || m.symbol === "NATGAS" ? 15 * 60_000 : 30 * 60_000;
      assert.equal(m.coolStallMs, clock, m.symbol);
    }
  });
});

describe("regime / spacing", () => {
  it("classifies ATR buckets", () => {
    assert.equal(classifyRegime(0.2), "low");
    assert.equal(classifyRegime(0.5), "normal");
    assert.equal(classifyRegime(0.9), "high");
    assert.equal(classifyRegime(1.3), "extreme");
  });

  it("clamps dynamic spacing to the locked 0.10%", () => {
    assert.equal(spacingFromAtr(0.1), 0.1);
    assert.equal(spacingFromAtr(1.0), 0.1);
    assert.equal(spacingFromAtr(2.0), 0.1);
  });
});

describe("impulse", () => {
  it("triggers buy on +0.28% and cools under 70% of a rung", () => {
    assert.equal(nextImpulse("none", 0.28), "buy");
    assert.equal(nextImpulse("buy", 0.06), "none");
    assert.equal(nextImpulse("none", -0.28), "sell");
    assert.equal(nextImpulse("sell", -0.06), "none");
  });

  it("holds impulse between trigger and cool", () => {
    assert.equal(nextImpulse("buy", 0.08), "buy");
  });

  it("excursion ignores the clock and cools on a retrace", () => {
    const down = excursionImpulse({ prev: "none", mark: 2423, anchor: 2640, extreme: null, trigger: 1.25, cool: 0.4 });
    assert.equal(down.impulse, "sell");
    const still = excursionImpulse({ prev: "sell", mark: 2423, anchor: 2640, extreme: 2423, trigger: 1.25, cool: 0.4 });
    assert.equal(still.impulse, "sell");
    const cool = excursionImpulse({ prev: "sell", mark: 2433, anchor: 2640, extreme: 2423, trigger: 1.25, cool: 0.4 });
    assert.equal(cool.impulse, "none");
    assert.ok(cool.retracePct >= 0.4 && cool.retracePct < 1.25);
    const reversal = excursionImpulse({ prev: "sell", mark: 2460, anchor: 2640, extreme: 2423, trigger: 1.25, cool: 0.4 });
    assert.equal(reversal.impulse, "none", "a large bounce still cools — it does not skip cool");
    assert.ok(reversal.retracePct >= 1.25);
  });

  it("TSLA up impulse cancels the resting sells and the cool places one bunch", () => {
    const s = createInitialState({ market: TSLA, startingEquity: 10_000 });
    const anchor = 375;
    s.lastFillPrice = anchor;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.impulseAnchor = anchor;
    s.position = { size: 0.4, entry: 360 };
    s.buyLots = [{ price: 360, qty: 0.4 }];
    let px = anchor;
    s.orders = [1, 2, 3].map((i) => {
      px = upLevel(px, TSLA.defaultFactor, TSLA.priceDecimals);
      return { id: `s${i}`, side: "sell" as const, price: px, qty: 0.06, notional: 23, placedAt: 1, mine: true };
    });
    setArmed(s, true);
    const high = roundPrice(anchor * 1.04, TSLA.priceDecimals);
    step(s, { now: 2_000, mark: high });
    assert.equal(s.impulse, "buy");
    assert.equal(s.position.size, 0.4, "the three sells are pulled, not filled");
    assert.ok(!s.orders.some((o) => o.side === "sell" && !o.holdUntilFill));
    const back = roundPrice(high * (1 - 0.009), TSLA.priceDecimals);
    step(s, { now: 4_000, mark: back });
    assert.equal(s.impulse, "none");
    const bunch = s.orders.find((o) => o.side === "sell" && o.holdUntilFill);
    assert.ok(bunch, "the cool places one sell bunch");
  });
});

describe("live account source of truth", () => {
  it("defaults to no equity until a live account is ingested", () => {
    const s = createInitialState();
    assert.equal(s.accountSource, "none");
    assert.equal(equity(s), 0);
    assert.equal(remainingCapacity(s), 0);
    setArmed(s, true);
    run(s, 0.7, 1_000);
    assert.equal(s.orders.length, 0);
  });

  it("uses live equity, position, and orders — never a starting balance", () => {
    const s = createInitialState();
    step(s, {
      now: 1_000,
      mark: 0.7,
      live: liveAccount({
        equity: 412.25,
        position: { size: -20, entry: 0.71 },
        positionNotional: 14.2,
        unrealizedPnl: 0.2,
        realizedPnl: 1.1,
      }),
    });
    assert.equal(s.accountSource, "live");
    assert.equal(equity(s), 412.25);
    assert.equal(s.position.size, -20);
    assert.equal(s.position.entry, 0.71);
    assert.equal(s.unrealizedPnl, 0.2);
    assert.ok(remainingCapacity(s) > ORDER_NOTIONAL);
  });

  it("does not cancel live working orders while disarmed", () => {
    const s = createInitialState();
    step(s, {
      now: 1_000,
      mark: 0.7,
      live: liveAccount({
        orders: [{ id: "99", side: "sell", price: 0.8, qty: 100, notional: 80, placedAt: 1 }],
      }),
    });
    assert.equal(s.orders.length, 1);
    assert.equal(s.actions.length, 0);
  });

  it("does not resurrect a cancelled live order from a stale snapshot", () => {
    const s = createInitialState();
    const liveOrder = { id: "301", side: "sell" as const, price: 0.8, qty: 100, notional: 80, placedAt: 1 };
    step(s, { now: 1_000, mark: 0.7, live: liveAccount({ orders: [liveOrder] }) });
    s.cancelledIds.push("301");
    s.cancelSentAt["301"] = 1_000;
    s.orders = [];
    step(s, { now: 2_000, mark: 0.7, live: liveAccount({ orders: [liveOrder] }) });
    assert.equal(s.orders.length, 1);
    assert.ok(s.cancelledIds.includes("301"));
    assert.equal(s.actions.length, 0);
    step(s, { now: 70_000, mark: 0.7, live: liveAccount({ orders: [liveOrder] }) });
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "301" && a.why === "still on book"));
  });

  it("order gone with unchanged position is a cancel, not a fill — keeps lastFill ±1", () => {
    const s = createInitialState({ startingEquity: 2000 });
    const last = 0.7172;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.position = { size: -1533.8, entry: last };
    setArmed(s, true);
    const farSell = {
      id: "far",
      side: "sell" as const,
      price: upLevel(upLevel(last, DEFAULT_FACTOR), DEFAULT_FACTOR),
      qty: 34.9,
      notional: 25,
      placedAt: 1,
    };
    const innerSell = upLevel(last, DEFAULT_FACTOR);
    step(s, {
      now: 1_000,
      mark: 0.71725,
      live: liveAccount({
        equity: 500,
        position: { size: -1533.8, entry: last },
        positionNotional: 1100,
        orders: [farSell],
      }),
    });
    s.actions = [];
    step(s, {
      now: 2_000,
      mark: 0.71725,
      live: liveAccount({
        equity: 500,
        position: { size: -1533.8, entry: last },
        positionNotional: 1100,
        orders: [],
      }),
    });
    assert.equal(s.fillsThisCycle.length, 0);
    assert.equal(s.lastFillPrice, last);
    const sellPrices = [
      ...s.orders.filter((o) => o.side === "sell").map((o) => o.price),
      ...s.actions.filter((a) => a.type === "place" && a.side === "sell").map((a) => a.price),
    ];
    assert.ok(sellPrices.some((p) => Math.abs(p - innerSell) < 1e-8), `expected inner sell ${innerSell} got ${sellPrices}`);
    assert.ok(sellPrices.every((p) => Math.abs(p - farSell.price) > 1e-8));
  });

  it("changes notional per level and resizes next place", () => {
    const s = createInitialState({ startingEquity: 2000 });
    setOrderNotional(s, 50);
    s.lastFillPrice = 0.7;
    s.lastFillAt = 1;
    setArmed(s, true);
    run(s, 0.7, 1_000);
    assert.equal(s.config.orderNotional, 50);
    assert.equal(s.orders[0]?.qty, baseQty(0.7, 50));
    setOrderNotional(s, 200);
    assert.equal(s.config.orderNotional, 200);
    assert.ok(s.actions.some((a) => a.type === "cancel"));
  });
});

describe("engine cycle", () => {
  it("cleans extra ±2 down to one buy and one sell", () => {
    const s = createInitialState({ startingEquity: 5000 });
    const last = 0.7172;
    const innerBuy = pair(last).buy;
    const innerSell = pair(last).sell;
    const farBuy = downLevel(innerBuy, DEFAULT_FACTOR);
    const farSell = upLevel(innerSell, DEFAULT_FACTOR);
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.position = { size: -140, entry: last };
    s.orders = [
      { id: "1", side: "buy", price: farBuy, qty: 34.9, notional: 25, placedAt: 1 },
      { id: "2", side: "sell", price: farSell, qty: 34.9, notional: 25, placedAt: 1 },
      { id: "3", side: "buy", price: innerBuy, qty: 34.9, notional: 25, placedAt: 1 },
      { id: "4", side: "sell", price: innerSell, qty: 34.9, notional: 25, placedAt: 1 },
    ];
    setArmed(s, true);
    run(s, 0.7172, 2_000);
    assert.equal(s.orders.filter((o) => o.side === "buy").length, 1);
    assert.equal(s.orders.filter((o) => o.side === "sell").length, 1);
    assert.ok(s.orders.length <= 2);
    assert.ok(s.actions.filter((a) => a.type === "cancel" || a.type === "cancel_all").length >= 2);
  });

  it("after a fill, leftover ±2 does not block opposite ±1 and is cleaned", () => {
    const s = createInitialState({ startingEquity: 2000 });
    const last = 0.7172;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.position = { size: -139.2, entry: last };
    const farSell = upLevel(upLevel(last, DEFAULT_FACTOR), DEFAULT_FACTOR);
    s.orders = [{ id: "old", side: "sell", price: farSell, qty: 34.9, notional: 25, placedAt: 1 }];
    setArmed(s, true);
    run(s, 0.71725, 2_000);
    const innerBuy = pair(last).buy;
    const innerSell = pair(last).sell;
    const sells = s.orders.filter((o) => o.side === "sell");
    const buys = s.orders.filter((o) => o.side === "buy");
    assert.equal(sells.length, 1);
    assert.ok(Math.abs(sells[0].price - innerSell) < 1e-8);
    assert.equal(buys.length, 1);
    assert.ok(Math.abs(buys[0].price - innerBuy) < 1e-8);
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "old"));
  });

  it("uses the fill closest to mark, not an older vanished ticket", () => {
    const s = createInitialState({ startingEquity: 5000 });
    const first = 0.7172;
    const sold = upLevel(first, DEFAULT_FACTOR);
    s.lastFillPrice = first;
    s.lastFillAt = 1;
    s.position = { size: -139.2, entry: first };
    setArmed(s, true);
    const oldBuy = {
      id: "old",
      side: "buy" as const,
      price: downLevel(first, DEFAULT_FACTOR),
      qty: 139.2,
      notional: 100,
      placedAt: 1,
    };
    const newSell = { id: "new", side: "sell" as const, price: sold, qty: 139.2, notional: 100, placedAt: 1 };
    step(s, {
      now: 1_000,
      mark: sold,
      live: liveAccount({
        equity: 500,
        position: { size: -139.2, entry: first },
        positionNotional: 100,
        orders: [oldBuy, newSell],
      }),
    });
    s.actions = [];
    step(s, {
      now: 2_000,
      mark: sold,
      live: liveAccount({
        equity: 500,
        position: { size: -278.4, entry: (first + sold) / 2 },
        positionNotional: 200,
        orders: [],
      }),
    });
    assert.equal(s.lastFillPrice, sold);
    const innerBuy = pair(sold).buy;
    const innerSell = pair(sold).sell;
    const placed = s.actions.filter((a) => a.type === "place").map((a) => a.price);
    const working = s.orders.map((o) => o.price);
    const prices = [...placed, ...working];
    assert.ok(prices.some((p) => Math.abs(p - innerSell) < 1e-8), `need +1 ${innerSell} got ${prices}`);
    assert.ok(prices.some((p) => Math.abs(p - innerBuy) < 1e-8), `need -1 ${innerBuy} got ${prices}`);
    assert.ok(prices.every((p) => Math.abs(p - sold) > 1e-8), `must not re-place fill ${sold}`);
  });

  it("position move then vanished order still counts as that fill (lagged REST)", () => {
    const s = createInitialState({ startingEquity: 5000 });
    const first = 0.7172;
    const sold = upLevel(first, DEFAULT_FACTOR);
    s.lastFillPrice = first;
    s.lastFillAt = 1;
    s.position = { size: -139.2, entry: first };
    setArmed(s, true);
    const newSell = { id: "new", side: "sell" as const, price: sold, qty: 139.2, notional: 100, placedAt: 1 };
    step(s, {
      now: 1_000,
      mark: sold,
      live: liveAccount({
        equity: 500,
        position: { size: -278.4, entry: sold },
        positionNotional: 200,
        orders: [newSell],
      }),
    });
    assert.equal(s.lastFillPrice, first);
    step(s, {
      now: 2_000,
      mark: sold,
      live: liveAccount({
        equity: 500,
        position: { size: -278.4, entry: sold },
        positionNotional: 200,
        orders: [],
      }),
    });
    assert.equal(s.lastFillPrice, sold);
  });

  it("NATGAS: mark through the +1 sell is not a fill — lastFill stays until pos changes", () => {
    const s = createInitialState({ market: NATGAS, startingEquity: 5000 });
    const last = 2.855;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.position = { size: 35, entry: last };
    const oldBuy = downLevel(last, NATGAS.defaultFactor, NATGAS.priceDecimals);
    setArmed(s, true);
    const crossed = levelsFromAnchor(last, NATGAS, NATGAS.defaultFactor).sell;
    const pastStart = roundPrice(last * (1 + (NATGAS.impulseTriggerPct + 0.05) / 100), NATGAS.priceDecimals);
    step(s, {
      now: 2_000,
      mark: Math.max(roundPrice(crossed * 1.0008, NATGAS.priceDecimals), pastStart),
      live: liveAccount({
        equity: 500,
        position: { size: 35, entry: last },
        positionNotional: 100,
        orders: [{ id: "old", side: "buy", price: oldBuy, qty: 34.36, notional: 96, placedAt: 1, mine: true }],
      }),
    });
    assert.equal(s.lastFillPrice, last);
    assert.equal(s.impulse, "buy");
  });

  it("NATGAS: a vanished sell is not a fill until the position moves", () => {
    const s = createInitialState({ market: NATGAS, startingEquity: 10_000 });
    const last = 2.9465;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.highestLvl = last;
    s.position = { size: 80, entry: last };
    const tp = levelsFromAnchor(last, NATGAS, NATGAS.defaultFactor).sell;
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: last,
      live: liveAccount({
        equity: 10_000,
        position: { size: 80, entry: last },
        positionNotional: 236,
        orders: [{ id: "tp", side: "sell", price: tp, qty: 4.4, notional: 13, placedAt: 1, mine: true }],
      }),
    });
    step(s, {
      now: 4_000,
      mark: roundPrice(tp * 1.0002, NATGAS.priceDecimals),
      live: liveAccount({
        equity: 10_000,
        position: { size: 80, entry: last },
        positionNotional: 236,
        orders: [],
      }),
    });
    assert.equal(s.lastFillPrice, last, "position has not moved, so the vanished sell is not a fill yet");
    const sells = s.actions.filter((a) => a.type === "place" && a.side === "sell");
    assert.ok(!sells.some((a) => Math.abs(a.price - tp) < 1e-6), "do not sell that level again while the fill is still unknown");
  });

  it("pending sell that fills before live id is seen walks lastFill — no second sell at same TP", () => {
    const s = createInitialState({ market: NATGAS, startingEquity: 10_000 });
    const last = 2.9465;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.highestLvl = last;
    s.position = { size: 80, entry: last };
    const tp = levelsFromAnchor(last, NATGAS, NATGAS.defaultFactor).sell;
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: last,
      live: liveAccount({
        equity: 10_000,
        position: { size: 80, entry: last },
        positionNotional: 236,
        orders: [],
      }),
    });
    s.actions = [];
    s.orders = [{ id: "pending:9", side: "sell", price: tp, qty: 7.52, notional: 22.49, placedAt: 2_000, mine: true }];
    step(s, {
      now: 4_000,
      mark: roundPrice(tp * 1.0003, NATGAS.priceDecimals),
      live: liveAccount({
        equity: 10_000,
        position: { size: 72.48, entry: last },
        positionNotional: 216,
        orders: [],
      }),
    });
    assert.ok(Math.abs((s.lastFillPrice ?? 0) - tp) < 1e-6);
    const sells = s.actions.filter((a) => a.type === "place" && a.side === "sell");
    assert.ok(!sells.some((a) => Math.abs(a.price - tp) < 1e-6), "must not re-sell the filled TP");
  });

  it("pending ghost does not log order-gone and expires so ±1 can re-place", () => {
    const s = createInitialState({ startingEquity: 5000 });
    const last = 0.7172;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.position = { size: -1533.8, entry: last };
    setArmed(s, true);
    const sell = upLevel(last, DEFAULT_FACTOR);
    s.orders = [{ id: "pending:1", side: "sell", price: sell, qty: 139.4, notional: 100, placedAt: 1 }];
    step(s, {
      now: 2_000,
      mark: 0.71729,
      live: liveAccount({
        equity: 500,
        position: { size: -1533.8, entry: last },
        positionNotional: 1100,
        orders: [],
      }),
    });
    assert.ok(!s.logs.some((l) => l.message.includes("order gone")));
    assert.ok(s.orders.some((o) => o.side === "sell" && o.id.startsWith("pending:")));
    step(s, {
      now: 50_000,
      mark: 0.71729,
      live: liveAccount({
        equity: 500,
        position: { size: -1533.8, entry: last },
        positionNotional: 1100,
        orders: [],
      }),
    });
    assert.ok(s.logs.some((l) => l.message.includes("pending") && l.message.includes("expired")));
    assert.ok(s.actions.some((a) => a.type === "place" && a.side === "sell"));
  });

  it("does not place on a rung that already has a foreign/leftover order", () => {
    const s = createInitialState({ startingEquity: 5000 });
    const last = 0.7172;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.position = { size: -1533.8, entry: last };
    const sell = upLevel(last, DEFAULT_FACTOR);
    const leftover: GridOrder = {
      id: "leftover",
      side: "sell",
      price: sell,
      qty: 139.4,
      notional: 100,
      placedAt: 1,
      mine: false,
    };
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 0.71729,
      live: liveAccount({
        equity: 500,
        position: { size: -1533.8, entry: last },
        positionNotional: 1100,
        orders: [leftover],
      }),
    });
    assert.equal(s.orders.filter((o) => o.side === "sell").length, 1);
    assert.equal(s.orders.find((o) => o.side === "sell")?.id, "leftover");
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "sell"));
    assert.ok(!s.actions.some((a) => a.type === "cancel" && a.orderId === "leftover"));
  });

  it("cancels a bot leftover on the fill price, then places real ±1", () => {
    const s = createInitialState({ startingEquity: 5000 });
    const last = 0.7172;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.position = { size: -1533.8, entry: last };
    const onFill: GridOrder = {
      id: "onfill",
      side: "buy",
      price: last,
      qty: 139.4,
      notional: 100,
      placedAt: 1,
      mine: true,
    };
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 0.71729,
      live: liveAccount({
        equity: 500,
        position: { size: -1533.8, entry: last },
        positionNotional: 1100,
        orders: [onFill],
      }),
    });
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "onfill"));
    const buy = pair(last).buy;
    const sell = pair(last).sell;
    const placed = s.actions.filter((a) => a.type === "place").map((a) => a.price);
    assert.ok(placed.some((p) => Math.abs(p - buy) < 1e-8));
    assert.ok(placed.some((p) => Math.abs(p - sell) < 1e-8));
  });

  it("without lastFill does not use average entry — no clean, no place on fill", () => {
    const s = createInitialState({ startingEquity: 5000 });
    const last = 0.7172;
    s.position = { size: 0, entry: 0 };
    s.lastFillPrice = null;
    const onFill: GridOrder = {
      id: "onfill",
      side: "buy",
      price: last,
      qty: 139.4,
      notional: 100,
      placedAt: 1,
      mine: false,
    };
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 0.71729,
      live: liveAccount({
        equity: 500,
        position: { size: 0, entry: 0 },
        positionNotional: 0,
        orders: [onFill],
      }),
    });
    assert.equal(s.lastFillPrice, null);
    assert.ok(!s.actions.some((a) => a.type === "place"));
    assert.equal(s.orders.find((o) => o.id === "onfill")?.id, "onfill");
  });

  it("open position with no saved lastFill waits for a fill — does not seed from mark", () => {
    const s = createInitialState({ startingEquity: 5000 });
    s.lastFillPrice = null;
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 0.71729,
      live: liveAccount({
        equity: 500,
        position: { size: -1533.8, entry: 0.72 },
        positionNotional: 1100,
        orders: [],
      }),
    });
    assert.equal(s.lastFillPrice, null);
    assert.ok(!s.actions.some((a) => a.type === "place"));
  });

  it("stale lastFill is not snapped to mark — ±1 stays around the fill", () => {
    const s = createInitialState({ startingEquity: 5000 });
    const last = 0.7172;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.position = { size: -1533.8, entry: last };
    setArmed(s, true);
    step(s, {
      now: 120_000,
      mark: 0.71725,
      live: liveAccount({
        equity: 500,
        position: { size: -1533.8, entry: last },
        positionNotional: 1100,
        orders: [
          { id: "oldb", side: "buy", price: 0.71363, qty: 34.8, notional: 25, placedAt: 1, mine: true },
          { id: "olds", side: "sell", price: 0.72079, qty: 34.8, notional: 25, placedAt: 1, mine: true },
        ],
      }),
    });
    assert.equal(s.lastFillPrice, last);
    const buy = pair(last).buy;
    const sell = pair(last).sell;
    const places = s.actions.filter((a) => a.type === "place");
    assert.ok(places.some((a) => a.side === "buy" && Math.abs(a.price - buy) < 1e-8));
    assert.ok(places.some((a) => a.side === "sell" && Math.abs(a.price - sell) < 1e-8));
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "oldb"));
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "olds"));
  });

  it("keeps lastFill when mark drifts — does not recenter on mark", () => {
    const s = createInitialState({ market: NATGAS, startingEquity: 5000 });
    const last = 2.9032;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.position = { size: 210.24, entry: 2.85 };
    const buy = downLevel(last, NATGAS.defaultFactor, NATGAS.priceDecimals);
    const sell = levelsFromAnchor(last, NATGAS, NATGAS.defaultFactor).sell;
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 2.9077,
      live: liveAccount({
        equity: 500,
        position: { size: 210.24, entry: 2.85 },
        positionNotional: 608,
        orders: [
          { id: "b", side: "buy", price: buy, qty: 8.6, notional: 25, placedAt: 1, mine: true },
          { id: "s", side: "sell", price: sell, qty: 8.6, notional: 25, placedAt: 1, mine: true },
        ],
      }),
    });
    assert.equal(s.lastFillPrice, last);
    assert.ok(!s.actions.some((a) => a.type === "cancel" && a.orderId === "b"));
    assert.ok(!s.actions.some((a) => a.type === "cancel" && a.orderId === "s"));
    assert.ok(!s.actions.some((a) => a.type === "place"));
  });

  it("does not place a duplicate on a rung that already has any order", () => {
    const s = createInitialState({ startingEquity: 5000 });
    const last = 0.7172;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.position = { size: -1533.8, entry: last };
    const buy = pair(last).buy;
    const sell = pair(last).sell;
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 0.71729,
      live: liveAccount({
        equity: 500,
        position: { size: -1533.8, entry: last },
        positionNotional: 1100,
        orders: [
          { id: "man", side: "buy", price: buy, qty: 10, notional: 7, placedAt: 1, mine: false },
        ],
      }),
    });
    const places = s.actions.filter((a) => a.type === "place");
    assert.ok(!places.some((a) => a.side === "buy"));
    assert.ok(!s.actions.some((a) => a.type === "cancel" && a.orderId === "man"));
    assert.ok(places.some((a) => a.side === "sell" && Math.abs(a.price - sell) < 1e-8));
  });

  it("cancels a bot twin on the same rung and leaves the manual", () => {
    const s = createInitialState({ startingEquity: 5000 });
    const last = 0.7172;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.position = { size: -1533.8, entry: last };
    const buy = pair(last).buy;
    const sell = pair(last).sell;
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 0.71729,
      live: liveAccount({
        equity: 500,
        position: { size: -1533.8, entry: last },
        positionNotional: 1100,
        orders: [
          { id: "man", side: "buy", price: buy, qty: 10, notional: 7, placedAt: 1, mine: false },
          { id: "twin", side: "buy", price: buy, qty: 34.9, notional: 25, placedAt: 1, mine: true },
          { id: "ok", side: "sell", price: sell, qty: 34.9, notional: 25, placedAt: 1, mine: true },
        ],
      }),
    });
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "twin"));
    assert.ok(!s.actions.some((a) => a.type === "cancel" && a.orderId === "man"));
    assert.ok(!s.actions.some((a) => a.type === "cancel" && a.orderId === "ok"));
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "buy"));
  });

  it("after a fill never cancels a manual leftover", () => {
    const s = createInitialState({ startingEquity: 5000 });
    const last = 0.7172;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.position = { size: -139.2, entry: last };
    const sold = upLevel(last, DEFAULT_FACTOR);
    const manualPx = 0.71008;
    setArmed(s, true);
    step(s, {
      now: 1_000,
      mark: sold,
      live: liveAccount({
        equity: 500,
        position: { size: -139.2, entry: last },
        positionNotional: 100,
        orders: [
          { id: "bot", side: "sell", price: sold, qty: 34.9, notional: 25, placedAt: 1, mine: true },
          { id: "man", side: "buy", price: manualPx, qty: 50, notional: 35, placedAt: 1, mine: false },
        ],
      }),
    });
    s.actions = [];
    step(s, {
      now: 2_000,
      mark: sold,
      live: liveAccount({
        equity: 500,
        position: { size: -174.1, entry: last },
        positionNotional: 125,
        orders: [{ id: "man", side: "buy", price: manualPx, qty: 50, notional: 35, placedAt: 1, mine: false }],
      }),
    });
    assert.ok(!s.actions.some((a) => a.type === "cancel" && a.orderId === "man"));
    assert.equal(s.orders.find((o) => o.id === "man")?.id, "man");
  });

  it("with lastFill and no bot orders, places the missing ±1", () => {
    const s = createInitialState({ startingEquity: 5000 });
    const last = 0.7172;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.position = { size: -1533.8, entry: last };
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 0.71729,
      live: liveAccount({
        equity: 500,
        position: { size: -1533.8, entry: last },
        positionNotional: 1100,
        orders: [],
      }),
    });
    const buy = pair(last).buy;
    const sell = pair(last).sell;
    const places = s.actions.filter((a) => a.type === "place");
    assert.ok(places.some((a) => a.side === "buy" && Math.abs(a.price - buy) < 1e-8));
    assert.ok(places.some((a) => a.side === "sell" && Math.abs(a.price - sell) < 1e-8));
  });

  it("infers lastFill from an existing bot ±1 pair", () => {
    const s = createInitialState({ startingEquity: 5000 });
    const last = 0.7172;
    const buy = pair(last).buy;
    const sell = pair(last).sell;
    s.lastFillPrice = null;
    s.position = { size: -1533.8, entry: last };
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 0.71729,
      live: liveAccount({
        equity: 500,
        position: { size: -1533.8, entry: last },
        positionNotional: 1100,
        orders: [
          { id: "b", side: "buy", price: buy, qty: 139.4, notional: 100, placedAt: 1, mine: true },
          { id: "s", side: "sell", price: sell, qty: 139.4, notional: 100, placedAt: 1, mine: true },
        ],
      }),
    });
    assert.ok(s.lastFillPrice && Math.abs(s.lastFillPrice - last) < 1e-4);
    assert.ok(!s.actions.some((a) => a.type === "place"));
  });

  it("first live snapshot does not treat the open position as fills", () => {
    const s = createInitialState({ market: NATGAS, startingEquity: 5000 });
    const last = 2.9;
    const buy = downLevel(last, NATGAS.defaultFactor, NATGAS.priceDecimals);
    const sell = levelsFromAnchor(last, NATGAS, NATGAS.defaultFactor).sell;
    s.lastFillPrice = null;
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 2.9,
      live: liveAccount({
        equity: 500,
        position: { size: 210.24, entry: 2.85 },
        positionNotional: 608,
        orders: [
          { id: "b", side: "buy", price: buy, qty: 8.62, notional: 25, placedAt: 1, mine: true },
          { id: "s", side: "sell", price: sell, qty: 8.62, notional: 25, placedAt: 1, mine: true },
        ],
      }),
    });
    assert.ok(s.lastFillPrice && Math.abs(s.lastFillPrice - last) < 0.002);
    assert.ok(!s.actions.some((a) => a.type === "cancel"));
    assert.ok(!s.actions.some((a) => a.type === "place"));
    assert.equal(s.orders.filter((o) => o.side === "buy").length, 1);
    assert.equal(s.orders.filter((o) => o.side === "sell").length, 1);
  });

  it("on-fill leftover infers lastFill and places real ±1, not the fill", () => {
    const s = createInitialState({ market: NATGAS, startingEquity: 5000 });
    const fill = 2.9;
    s.lastFillPrice = null;
    s.position = { size: 210.24, entry: 2.85 };
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 2.899,
      live: liveAccount({
        equity: 10_000,
        position: { size: 210.24, entry: 2.85 },
        positionNotional: 608,
        orders: [{ id: "onfill", side: "sell", price: fill, qty: 8.62, notional: 25, placedAt: 1, mine: true }],
      }),
    });
    const buy = downLevel(fill, NATGAS.defaultFactor, NATGAS.priceDecimals);
    const sell = levelsFromAnchor(fill, NATGAS, NATGAS.defaultFactor).sell;
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "onfill"));
    const places = s.actions.filter((a) => a.type === "place");
    assert.ok(places.some((a) => a.side === "buy" && Math.abs(a.price - buy) < 1e-4));
    assert.ok(places.some((a) => a.side === "sell" && Math.abs(a.price - sell) < 1e-4));
    assert.ok(!places.some((a) => Math.abs(a.price - fill) < 1e-4));
  });

  it("when flat and armed with no fill, does not seed from mark", () => {
    const s = createInitialState({ startingEquity: 1000 });
    setArmed(s, true);
    run(s, 0.7, 1_000);
    assert.equal(s.orders.length, 0);
    assert.equal(s.actions.length, 0);
  });

  it("rejects remaining < $25", () => {
    const s = createInitialState({ startingEquity: 3 });
    s.lastFillPrice = 0.7;
    s.lastFillAt = 1;
    setArmed(s, true);
    step(s, {
      now: 1_000,
      mark: 0.7,
      live: liveAccount({ equity: 0.5, position: { size: 0, entry: 0 }, positionNotional: 0 }),
    });
    assert.equal(s.orders.filter((o) => !o.id.startsWith("pending:")).length, 0);
    assert.ok(s.logs.some((l) => l.level === "gate" && l.message.includes("remaining")));
  });

  it("fills a sell and then places missed ±1", () => {
    const s = createInitialState({ startingEquity: 2000 });
    setArmed(s, true);
    const mark0 = 0.7;
    run(s, mark0, 1_000);
    assert.equal(s.orders.length, 0);
    const seedPx = upLevel(mark0, DEFAULT_FACTOR);
    s.orders = [{ id: "seed", side: "sell", price: seedPx, qty: 100, notional: 70, placedAt: 1_000 }];
    run(s, seedPx, 2_000);
    assert.equal(s.fillsThisCycle.length, 1);
    assert.ok(s.position.size < 0);
    const prices = s.orders.map((o) => o.price).sort();
    const expectedBuy = pair(seedPx).buy;
    const expectedSell = pair(seedPx).sell;
    assert.ok(prices.includes(expectedBuy));
    assert.ok(prices.includes(expectedSell));
  });

  it("NATGAS accumulate: seeds −1 from mark at 0.75%, TP reduce-only", () => {
    const s = createInitialState({ market: NATGAS, startingEquity: 2000 });
    setArmed(s, true);
    run(s, 2.85, 1_000);
    assert.ok(s.lastFillPrice && Math.abs(s.lastFillPrice - 2.85) < 1e-6);
    const buy = downLevel(2.85, NATGAS.defaultFactor, NATGAS.priceDecimals);
    assert.ok(s.actions.some((a) => a.type === "place" && a.side === "buy" && Math.abs(a.price - buy) < 1e-6));
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "sell"));
  });

  it("freezes all new limits during impulse so a walk cannot staircase", () => {
    const s = createInitialState({ startingEquity: 2000 });
    const t0 = 100_000;
    for (let i = 0; i < 8; i++) {
      run(s, 0.7, t0 + i * 2_000);
    }
    s.lastFillPrice = 0.7;
    s.lastFillAt = t0;
    s.position = { size: -baseQty(0.7), entry: 0.7 };
    setArmed(s, true);
    run(s, 0.7, t0 + 16_000);
    s.orders = [];
    s.actions = [];
    run(s, 0.7 * 1.0035, t0 + 16_000 + 50_000);
    assert.equal(s.impulse, "buy");
    assert.ok(s.logs.some((l) => l.level === "impulse" && l.message.includes("UP impulse start") && l.message.includes("bunch waits")));
    assert.equal(s.orders.length, 0);
  });

  it("does not backfill a ladder after price walks", () => {
    const s = createInitialState({ startingEquity: 5000 });
    s.lastFillPrice = 0.7;
    s.lastFillAt = 1;
    s.position = { size: -baseQty(0.7), entry: 0.7 };
    setArmed(s, true);
    run(s, 0.73, 10_000);
    assert.ok(s.orders.length <= 2);
    assert.ok(s.orders.filter((o) => o.side === "buy").length <= 1);
    assert.ok(s.orders.filter((o) => o.side === "sell").length <= 1);
    assert.equal(s.lastFillPrice, 0.7);
  });

  it("remaining uses leverage * equity minus position and pending", () => {
    const s = createInitialState({ startingEquity: 1000 });
    s.mark = 0.7;
    s.position = { size: -baseQty(0.7), entry: 0.7 };
    const eq = equity(s, 0.7);
    const rem = remainingCapacity(s, 0.7);
    assert.ok(eq > 900);
    assert.ok(rem < eq * 25);
    assert.ok(rem > ORDER_NOTIONAL);
  });

  it("remaining shares equity: other-market margin is not available", () => {
    const s = createInitialState({ startingEquity: 1000 });
    s.mark = 0.7;
    s.foreignMargin = 400;
    const rem = remainingCapacity(s, 0.7);
    assert.equal(rem, (1000 - 400) * 25);
  });

  it("keeps fixed spacing and does not re-grid on ATR candles", () => {
    const s = createInitialState({ startingEquity: 2000, dynamicSpacing: true });
    s.lastFillPrice = 0.7;
    s.lastFillAt = 1;
    setArmed(s, true);
    const low = hourlyFromAtrPct(0.4, 0.7);
    run(s, 0.7, 1_000, { hourly: low });
    const high = hourlyFromAtrPct(1.1, 0.7);
    high.forEach((c, i) => {
      c.t = (low.at(-1)?.t ?? 0) + (i + 1) * 3_600_000;
    });
    run(s, 0.7, 2_000, { hourly: [...low.slice(-2), ...high] });
    assert.equal(s.spacingPct, DEFAULT_SPACING_PCT);
    assert.equal(s.config.dynamicSpacing, false);
    assert.ok(!s.actions.some((a) => a.type === "cancel_all" && String(a.why).includes("spacing")));
  });

  it("impulse cool far clears bot leftovers then mid LIMIT then ±1", () => {
    const s = createInitialState({ startingEquity: 8000 });
    const t0 = 100_000;
    for (let i = 0; i < 10; i++) run(s, 0.7, t0 + i * 2_000);
    s.lastFillPrice = 0.7;
    s.lastFillAt = t0;
    s.position = { size: -20 * baseQty(0.7), entry: 0.7 };
    const pairOld = pair(0.7);
    s.orders = [
      {
        id: "pair-buy",
        side: "buy",
        price: pairOld.buy,
        qty: 34.9,
        notional: 25,
        placedAt: t0,
        mine: true,
      },
      {
        id: "old-extra",
        side: "buy",
        price: 0.68,
        qty: 34.9,
        notional: 25,
        placedAt: t0,
        mine: true,
      },
      {
        id: "manual-buy",
        side: "buy",
        price: 0.66,
        qty: 10,
        notional: 7,
        placedAt: t0,
        mine: false,
      },
    ];
    setArmed(s, true);
    run(s, 0.73, t0 + 50_000);
    assert.equal(s.impulse, "buy");
    assert.ok(!s.actions.some((a) => a.type === "place"), "the impulse itself places nothing");
    assert.ok(!s.actions.some((a) => a.type === "cancel" && a.orderId === "manual-buy"));
    const cool = 0.729;
    run(s, cool, t0 + 52_000);
    assert.equal(s.impulse, "none");
    const catchActions = s.actions.slice();
    assert.equal(
      catchActions.find((a) => a.type === "place" && a.exec === "market"),
      undefined,
    );
    assert.ok(!catchActions.some((a) => a.type === "cancel" && a.orderId === "manual-buy"));
    assert.ok(s.orders.some((o) => o.id === "manual-buy"));
    const one = baseQty(cool);
    const lim = catchActions.find((a) => a.type === "place" && a.side === "sell");
    assert.ok(lim && lim.type === "place");
    assert.ok(Math.abs(lim.price - cool) < 0.0001, "one tick off the cool mark");
    assert.ok(lim.qty > one * 1.5, "full levels passed, not a single ticket");
    const hold = s.orders.find((o) => o.holdUntilFill && o.side === "sell");
    assert.ok(hold);
    assert.ok(Math.abs((s.lastFillPrice ?? 0) - 0.7) > 0.001, "anchor moves to the last full level, not the old fill");
    assert.ok(Math.abs((s.lastFillPrice ?? 0) - hold.price) > 1e-6, "anchor is not recentered onto the bunch");
    const holdId = hold.id;
    run(s, hold.price * 0.999, t0 + 200_000);
    assert.ok(s.orders.some((o) => o.id === holdId && o.holdUntilFill), "bunch still resting");
    assert.ok(!s.actions.some((a) => a.type === "cancel" && a.orderId === holdId));
  });

  it("impulse cool reducing bunch on a small book leaves 1 lvl, not 8", () => {
    const s = createInitialState({ startingEquity: 8000 });
    const t0 = 100_000;
    for (let i = 0; i < 10; i++) run(s, 0.7, t0 + i * 2_000);
    s.lastFillPrice = 0.7;
    s.lastFillAt = t0;
    s.position = { size: -3 * baseQty(0.7), entry: 0.7 };
    setArmed(s, true);
    run(s, 0.68, t0 + 50_000);
    assert.equal(s.impulse, "sell");
    const cooled = 0.6812;
    run(s, cooled, t0 + 52_000);
    assert.equal(s.impulse, "none");
    const bunch = s.orders.find((o) => o.holdUntilFill && o.side === "buy" && Math.abs(o.price - cooled) < 0.0001);
    assert.ok(bunch, "3-ticket book still bunches the levels it passed");
    assert.ok(bunch.qty + 0.2 >= baseQty(cooled));
    assert.ok(bunch.qty <= Math.abs(s.position.size) + 1e-6, "a reducing bunch cannot exceed the position");
  });

  it("impulse cool near last fill uses a limit at mark then ±1", () => {
    const s = createInitialState({ startingEquity: 8000 });
    const t0 = 100_000;
    for (let i = 0; i < 10; i++) run(s, 0.7, t0 + i * 2_000);
    s.lastFillPrice = 0.7;
    s.lastFillAt = t0;
    s.position = { size: -baseQty(0.7), entry: 0.7 };
    setArmed(s, true);
    const near = 0.73 * (1 - 0.001);
    const live = liveAccount({
      equity: 5000,
      position: { size: -35, entry: 0.7 },
      positionNotional: 25,
    });
    step(s, { now: t0 + 50_000, mark: 0.73, live });
    assert.equal(s.impulse, "buy");
    step(s, { now: t0 + 52_000, mark: near, live });
    assert.equal(s.impulse, "none");
    const catchActions = s.actions.slice();
    assert.equal(
      catchActions.find((a) => a.type === "place" && a.exec === "market"),
      undefined,
    );
    const lim = catchActions.find((a) => a.type === "place");
    assert.ok(lim);
  });

  it("public snapshot exposes levels and bias", () => {
    const s = createInitialState({ startingEquity: 1000 });
    setArmed(s, true);
    run(s, 0.72, 5_000);
    const snap = snapshotPublic(s);
    assert.equal(snap.bias, "flat");
    assert.equal(snap.levels.sell, upLevel(0.72, factorFromSpacing(snap.spacingPct)));
    assert.equal(snap.armed, true);
  });
});

describe("SPCX accumulate", () => {
  it("a full sleeve still buys while the total cap has room, and still sells", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 500 });
    const last = 140;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 11, entry: 138 };
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 140.2,
      live: liveAccount({
        equity: 500,
        position: { size: 11, entry: 138 },
        positionNotional: 1542,
        orders: [],
      }),
    });
    const places = s.actions.filter((a) => a.type === "place");
    assert.ok(buyUsedUsd(s) >= buyCapUsd(s), "this card is over its own sleeve");
    assert.ok(underTotalCap(s, 25), "the book still has room");
    assert.ok(places.some((a) => a.side === "buy"), "the sleeve does not block the buy");
    const sell = places.find((a) => a.side === "sell");
    assert.ok(sell);
    assert.equal(sell.reduceOnly, true);
    s.portfolioUsedUsd = totalCapUsd(s);
    s.actions = [];
    step(s, {
      now: 4_000,
      mark: 140.2,
      live: liveAccount({
        equity: 500,
        position: { size: 11, entry: 138 },
        positionNotional: 1542,
        orders: s.orders,
      }),
    });
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "buy"), "the total cap blocks the next buy");
  });

  it("sells 25% at/above highest_lvl and 90% below, never shorts", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 5000 });
    const last = 138;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 5, entry: 137 };
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 138.1,
      live: liveAccount({
        equity: 2000,
        position: { size: 5, entry: 137 },
        positionNotional: 690,
        orders: [],
      }),
    });
    const sell = s.actions.find((a) => a.type === "place" && a.side === "sell");
    assert.ok(sell);
    const px = levelsFromAnchor(last, SPCX, SPCX.defaultFactor).sell;
    assert.ok(Math.abs(sell.price - px) < 1e-9);
    const expectUsd = 25 * 0.9;
    assert.ok(Math.abs(sell.qty * sell.price - expectUsd) / expectUsd < 0.35);
    assert.equal(sell.reduceOnly, true);

    const flat = createInitialState({ market: SPCX, startingEquity: 5000 });
    flat.lastFillPrice = 140;
    flat.lastFillAt = 1;
    setArmed(flat, true);
    step(flat, {
      now: 2_000,
      mark: 140.2,
      live: liveAccount({ equity: 2000, position: { size: 0, entry: 0 }, orders: [] }),
    });
    assert.ok(!flat.actions.some((a) => a.type === "place" && a.side === "sell"));
  });

  it("ratchets highest_lvl up on fill and never down", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 5000 });
    s.highestLvl = 140;
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.position = { size: 4, entry: 139 };
    const sellPx = levelsFromAnchor(140, SPCX, SPCX.defaultFactor).sell;
    setArmed(s, true);
    step(s, {
      now: 1_000,
      mark: 140.2,
      live: liveAccount({
        equity: 2000,
        position: { size: 4, entry: 139 },
        positionNotional: 560,
        orders: [{ id: "s", side: "sell", price: sellPx, qty: 0.07, notional: 10, placedAt: 1, mine: true }],
      }),
    });
    step(s, {
      now: 2_000,
      mark: 141.5,
      live: liveAccount({
        equity: 2000,
        position: { size: 3.93, entry: 139 },
        positionNotional: 556,
        orders: [],
      }),
    });
    assert.ok((s.highestLvl ?? 0) >= 140);
    const hi = s.highestLvl!;
    step(s, {
      now: 3_000,
      mark: 138,
      live: liveAccount({
        equity: 2000,
        position: { size: 3.93, entry: 139 },
        positionNotional: 542,
        orders: [],
      }),
    });
    assert.equal(s.highestLvl, hi);
  });

  it("up impulse buys one ticket and rests a reduce-only above it", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 5000 });
    const last = 140;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 4, entry: 138 };
    const t0 = 10_000;
    setArmed(s, true);
    step(s, {
      now: t0 + 50_000,
      mark: 142.6,
      live: liveAccount({
        equity: 2000,
        position: { size: 4, entry: 138 },
        positionNotional: 560,
        orders: [],
      }),
    });
    assert.equal(s.impulse, "buy");
    assert.ok(!s.actions.some((a) => a.type === "place"), "impulse follows; it does not place");
    step(s, {
      now: t0 + 51_000,
      mark: 143,
      live: liveAccount({
        equity: 2000,
        position: { size: 4, entry: 138 },
        positionNotional: 572,
        orders: [],
      }),
    });
    assert.equal(s.impulse, "buy");
    assert.equal(s.actions.filter((a) => a.type === "place").length, 0, "a new high still places nothing");
    const cooled = roundPrice(143 * (1 - SPCX.defaultSpacingPct / 100), SPCX.priceDecimals);
    step(s, {
      now: t0 + 52_000,
      mark: cooled,
      live: liveAccount({
        equity: 2000,
        position: { size: 4, entry: 138 },
        positionNotional: 560,
        orders: [],
      }),
    });
    assert.equal(s.impulse, "none");
    const sells = s.orders.filter((o) => o.holdUntilFill && o.side === "sell");
    assert.equal(sells.length, 1, "one reduce at the cool mark");
    assert.ok(Math.abs(sells[0]!.price - cooled) < 0.05);
  });

  it("bunches only the full levels, then ±1 at the next level and the one before", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 20_000 });
    const origin = 140;
    const extreme = roundPrice(origin * SPCX.defaultFactor ** 3.67, SPCX.priceDecimals);
    s.lastFillPrice = origin;
    s.lastFillAt = 1;
    s.highestLvl = origin;
    s.position = { size: 20, entry: 138 };
    setArmed(s, true);
    const live = (mark: number) =>
      liveAccount({
        equity: 20_000,
        position: { size: 20, entry: 138 },
        positionNotional: 20 * mark,
        orders: [],
      });
    step(s, { now: 10_000, mark: extreme, live: live(extreme) });
    assert.equal(s.impulse, "buy");
    const cooled = roundPrice(extreme / SPCX.defaultFactor, SPCX.priceDecimals);
    step(s, { now: 12_000, mark: cooled, live: live(cooled) });
    assert.equal(s.impulse, "none");
    const bunch = s.orders.find((o) => o.holdUntilFill && o.side === "sell");
    assert.ok(bunch, "full levels to the cool price, one sell at the mark");
    const two = baseQty(bunch!.price, 50, SPCX.sizeDecimals);
    assert.ok(Math.abs(bunch!.qty - two) / two < 0.2, `2 tickets to the cool, not the extreme, got ${bunch?.qty} vs ${two}`);
    const anchor = roundPrice(origin * SPCX.defaultFactor ** 2, SPCX.priceDecimals);
    const plus = levelsFromAnchor(anchor, SPCX, SPCX.defaultFactor).sell;
    const minus = downLevel(anchor, SPCX.defaultFactor, SPCX.priceDecimals);
    const sell = s.orders.find((o) => !o.holdUntilFill && o.side === "sell");
    const buy = s.orders.find((o) => !o.holdUntilFill && o.side === "buy");
    assert.ok(sell && Math.abs(sell.price - plus) < 0.05, `take-profit 1.1 above the level, got ${sell?.price} want ${plus}`);
    assert.ok(buy && Math.abs(buy.price - minus) < 0.05, `−1 one level under the cool, got ${buy?.price} want ${minus}`);
  });

  it("a filled cool bunch does not pull the ±1 off the full levels", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 20_000 });
    const origin = 140;
    s.lastFillPrice = origin;
    s.lastFillAt = 1;
    s.highestLvl = origin;
    s.position = { size: 20, entry: 138 };
    setArmed(s, true);
    const live = (mark: number, size: number, orders: GridOrder[]) =>
      liveAccount({
        equity: 20_000,
        position: { size, entry: 138 },
        positionNotional: size * mark,
        orders,
      });
    const extreme = roundPrice(origin * SPCX.defaultFactor ** 3.67, SPCX.priceDecimals);
    step(s, { now: 10_000, mark: extreme, live: live(extreme, 20, []) });
    const cooled = roundPrice(extreme / SPCX.defaultFactor, SPCX.priceDecimals);
    step(s, { now: 12_000, mark: cooled, live: live(cooled, 20, []) });
    const anchor = roundPrice(origin * SPCX.defaultFactor ** 2, SPCX.priceDecimals);
    const plus = levelsFromAnchor(anchor, SPCX, SPCX.defaultFactor).sell;
    const minus = downLevel(anchor, SPCX.defaultFactor, SPCX.priceDecimals);
    const echoed = s.orders.map((o, i) => ({ ...o, id: `ex-${i}` }));
    step(s, { now: 20_000, mark: cooled, live: live(cooled, 20, echoed) });
    const bunch = s.orders.find((o) => o.holdUntilFill && o.side === "sell");
    assert.ok(bunch, "bunch still resting before the fill");
    const rest = s.orders.filter((o) => o.id !== bunch!.id);
    step(s, { now: 30_000, mark: bunch!.price, live: live(bunch!.price, 20 - bunch!.qty, rest) });
    assert.ok(Math.abs((s.lastFillPrice ?? 0) - anchor) < 0.05, `anchor stays on the full level, got ${s.lastFillPrice}`);
    const sell = s.orders.find((o) => !o.holdUntilFill && o.side === "sell");
    const buy = s.orders.find((o) => o.side === "buy" && !o.holdUntilFill);
    assert.ok(sell && Math.abs(sell.price - plus) < 0.05, `+1 stays one level above the cool, got ${sell?.price}`);
    assert.ok(buy && Math.abs(buy.price - minus) < 0.05, `−1 stays one level under the cool, got ${buy?.price}`);
    assert.equal(
      s.actions.filter((a) => a.type === "cancel").length,
      0,
      `no cancel of the restored pair: ${s.actions.filter((a) => a.type === "cancel").map((a) => a.why).join(", ")}`,
    );
  });

  it("marks the impulse order filled or canceled and keeps the impulse percent", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 8000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 4, entry: 138 };
    setArmed(s, true);
    const live = (size: number, mark: number, orders: GridOrder[]) =>
      liveAccount({
        equity: 8000,
        position: { size, entry: 138 },
        positionNotional: size * mark,
        orders,
      });
    step(s, { now: 10_000, mark: 142.6, live: live(4, 142.6, []) });
    assert.equal(s.impulse, "buy");
    assert.ok(!s.orders.some((o) => o.holdUntilFill), "no probe on the arm");
    const cooled = roundPrice(142.6 * (1 - SPCX.defaultSpacingPct / 100), SPCX.priceDecimals);
    step(s, { now: 12_000, mark: cooled, live: live(4, cooled, []) });
    assert.equal(s.impulse, "none");
    const sell = s.orders.find((o) => o.side === "sell" && o.holdUntilFill);
    assert.ok(sell, "the cool sells one ticket");
    const sellRow = s.orderLog.find((r) => r.id === sell.journalId);
    assert.equal(sellRow?.status, "open");
    assert.equal(sellRow?.impulse, "buy");
    assert.ok((sellRow?.impulsePct ?? 0) > 0);
    setArmed(s, false);
    const closed = s.orderLog.find((r) => r.id === sell.journalId);
    assert.equal(closed?.status, "canceled");
  });

  it("UP switch on a hard reversal sells that leg once and the new leg is DOWN", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 5000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 4, entry: 130 };
    const t0 = 10_000;
    setArmed(s, true);
    step(s, {
      now: t0 + 50_000,
      mark: 142.6,
      live: liveAccount({
        equity: 2000,
        position: { size: 4, entry: 130 },
        positionNotional: 560,
        orders: [],
      }),
    });
    assert.equal(s.impulse, "buy");
    assert.ok(!s.orders.some((o) => o.holdUntilFill), "no order until the leg cools or switches");
    step(s, {
      now: t0 + 100_000,
      mark: 136,
      live: liveAccount({
        equity: 2000,
        position: { size: 4, entry: 130 },
        positionNotional: 544,
        orders: [],
      }),
    });
    assert.equal(s.impulse, "sell", "giveback past the trigger switches to DOWN on this tick");
    const sellBunch = s.orders.filter((o) => o.holdUntilFill && o.side === "sell");
    assert.equal(sellBunch.length, 1, "one sell at the switch mark");
    assert.ok(Math.abs(sellBunch[0]!.price - 136) < 0.05);
    assert.ok(s.logs.some((l) => l.message.includes("impulse switch")));
    assert.ok(!s.logs.some((l) => l.message.includes("no flip")));
    assert.ok(!s.logs.some((l) => l.message.includes("impulse start after cool")));
  });

  it("DOWN switch on a hard reversal buys that dump once and the new leg is UP", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 8000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 4, entry: 138 };
    const t0 = 10_000;
    s.markHistory = [
      { t: t0, p: 140 },
      { t: t0 + 50_000, p: 136 },
    ];
    setArmed(s, true);
    const down = liveAccount({
      equity: 8000,
      position: { size: 4, entry: 138 },
      positionNotional: 544,
      orders: [],
    });
    step(s, { now: t0 + 50_000, mark: 136, live: down });
    assert.equal(s.impulse, "sell");
    assert.ok(Math.abs((s.impulseExtreme ?? 0) - 136) < 0.05);
    step(s, {
      now: t0 + 100_000,
      mark: 142,
      live: liveAccount({
        equity: 8000,
        position: { size: 4, entry: 138 },
        positionNotional: 568,
        orders: [],
      }),
    });
    assert.equal(s.impulse, "buy", "giveback past the trigger switches to UP on this tick");
    const buys = s.orders.filter((o) => o.holdUntilFill && o.side === "buy");
    assert.equal(buys.length, 1, "one buy at the switch mark");
    assert.ok(Math.abs(buys[0]!.price - 142) < 0.05);
    const one = baseQty(142, 25, SPCX.sizeDecimals);
    assert.ok(buys[0]!.qty > one * 1.5, "the finished leg bunches the full levels it passed");
    assert.ok(s.logs.some((l) => l.message.includes("impulse switch")));
    assert.ok(!s.logs.some((l) => l.message.includes("impulse start after cool")));
  });

  it("dump cool uses the same leftovers → bunch → ±1 path", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 5000 });
    const last = 140;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 4, entry: 138 };
    const t0 = 10_000;
    s.markHistory = [
      { t: t0, p: 140 },
      { t: t0 + 50_000, p: 136 },
    ];
    setArmed(s, true);
    const live = liveAccount({
      equity: 2000,
      position: { size: 4, entry: 138 },
      positionNotional: 544,
      orders: [],
    });
    step(s, { now: t0 + 50_000, mark: 136, live });
    assert.equal(s.impulse, "sell");
    step(s, { now: t0 + 52_000, mark: 137, live });
    assert.equal(s.impulse, "none");
    const mid = 137;
    assert.ok(
      s.orders.some((o) => o.holdUntilFill && o.side === "buy" && Math.abs(o.price - mid) < 0.05),
      "buy bunch at mid",
    );
    assert.ok(Math.abs((s.lastFillPrice ?? 0) - mid) > 0.05, "anchor is the last full level, not the cool mark");
    const buy = downLevel(s.lastFillPrice ?? mid, SPCX.defaultFactor, SPCX.priceDecimals);
    assert.ok(
      s.orders.some((o) => o.side === "buy" && !o.holdUntilFill && Math.abs(o.price - buy) < 0.05),
      "±1 buy is its own group, one level under the cool bunch",
    );
    assert.ok(!s.actions.some((a) => a.type === "place" && a.why.includes("catch-exit")));
  });

  it("NATGAS cools one 0.75% level back after a 1% impulse and bunches the buy", () => {
    const s = createInitialState({ market: NATGAS, startingEquity: 10_000 });
    const last = 2.85;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.highestLvl = last;
    s.position = { size: 40, entry: 2.8 };
    const t0 = 10_000;
    const dumped = roundPrice(last * (1 - (NATGAS.impulseTriggerPct + 0.05) / 100), NATGAS.priceDecimals);
    s.markHistory = [
      { t: t0, p: last },
      { t: t0 + 50_000, p: dumped },
    ];
    setArmed(s, true);
    const live = liveAccount({
      equity: 10_000,
      position: { size: 40, entry: 2.8 },
      positionNotional: 40 * dumped,
      orders: [],
    });
    step(s, { now: t0 + 50_000, mark: dumped, live });
    assert.equal(s.impulse, "sell");
    const bounced = roundPrice(dumped * NATGAS.defaultFactor, NATGAS.priceDecimals);
    step(s, { now: t0 + 52_000, mark: bounced, live });
    assert.equal(s.impulse, "none", "one 0.75% level back cools; it is not a 1% switch");
    assert.ok(!s.orders.some((o) => o.holdUntilFill), "the end is under one full level, so no bunch");
    assert.ok(s.orders.some((o) => o.side === "buy" && !o.holdUntilFill), "the ±1 buy is restored");
  });

  it("reopens a cool bunch until the position marks the fill", () => {
    const s = createInitialState({ market: NATGAS, startingEquity: 10_000 });
    s.lastFillPrice = 3;
    s.lastFillAt = 1;
    s.highestLvl = 3;
    s.position = { size: 200, entry: 3.05 };
    setArmed(s, true);
    const liveBuy = roundPrice(3 / NATGAS.defaultFactor, NATGAS.priceDecimals);
    const hold = {
      id: "bunch-live",
      side: "buy" as const,
      price: liveBuy,
      qty: 8.45,
      notional: 25,
      placedAt: 1,
      mine: true,
      holdUntilFill: true,
    };
    const book = (size: number, orders: typeof s.orders) =>
      liveAccount({
        equity: 10_000,
        position: { size, entry: 3.05 },
        positionNotional: size * 3,
        orders,
      });
    step(s, { now: 10_000, mark: 3, live: book(200, [hold]) });
    assert.ok(s.openHolds.some((t) => t.side === "buy" && Math.abs(t.price - liveBuy) < 1e-6));
    step(s, { now: 40_000, mark: 3, live: book(200, []) });
    assert.equal(s.fillsThisCycle.length, 0);
    const again = s.actions.find((a) => a.type === "place" && a.side === "buy" && Math.abs(a.price - liveBuy) < 1e-6);
    assert.ok(again, "missing bunch is put back");
    assert.equal(again.qty, 8.45);
    s.orders = s.orders.filter((o) => o.holdUntilFill && Math.abs(o.price - liveBuy) < 1e-6);
    step(s, { now: 80_000, mark: 2.95, live: book(208.45, []) });
    assert.ok(s.fillsThisCycle.some((f) => f.side === "buy" && Math.abs(f.price - liveBuy) < 1e-6));
    assert.ok(!s.openHolds.some((t) => Math.abs(t.price - liveBuy) < 1e-6));
    s.actions = [];
    step(s, { now: 120_000, mark: 2.95, live: book(208.45, []) });
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "buy" && Math.abs(a.price - liveBuy) < 1e-6));
  });

  it("a further low replaces the bunch with one accumulated order", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 8000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 4, entry: 138 };
    setArmed(s, true);
    const live = (mark: number, orders: typeof s.orders = []) =>
      liveAccount({
        equity: 8000,
        position: { size: 4, entry: 138 },
        positionNotional: 4 * mark,
        orders,
      });
    step(s, { now: 10_000, mark: 136, live: live(136) });
    assert.equal(s.impulse, "sell");
    assert.equal(s.campaignOrigin, 140);
    step(s, { now: 12_000, mark: 137, live: live(137) });
    assert.equal(s.impulse, "none");
    const first = s.orders.find((o) => o.holdUntilFill && o.side === "buy");
    assert.ok(first);
    const firstQty = first.qty;
    first.id = "bunch-1";
    s.holdIds = ["bunch-1"];
    s.orders = s.orders.map((o) => (o.holdUntilFill && o.side === "buy" ? first : o));
    step(s, { now: 20_000, mark: 132, live: live(132, [first]) });
    assert.equal(s.impulse, "sell", "a new low starts the down leg again");
    assert.ok(!s.orders.some((o) => o.id === "bunch-1"), "the new impulse parks the resting buy");
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "bunch-1"));
    assert.ok(s.openHolds.some((t) => t.parked && t.side === "buy"));
    step(s, { now: 22_000, mark: 133.1, live: live(133.1) });
    assert.equal(s.impulse, "none");
    const buys = s.orders.filter((o) => o.holdUntilFill && o.side === "buy");
    assert.equal(buys.length, 1, "traded through the old buy, so it is one order at the new cool");
    const fresh = baseQty(133.1, 25, SPCX.sizeDecimals);
    assert.ok(buys[0]!.qty > firstQty + fresh * 0.5, "the old size is added to the new bunch");
    assert.ok(buys[0]!.price < first.price, "the order sits at the new cool, not back at the old price");
    assert.ok(!s.orders.some((o) => Math.abs(o.price - first.price) < 0.05));
  });

  it("an up leg puts the stale buy back and still sells at the cool", () => {
    const s = createInitialState({ market: TSLA, startingEquity: 10_000 });
    s.lastFillPrice = 375;
    s.lastFillAt = 1;
    s.highestLvl = 375;
    s.position = { size: 2, entry: 370 };
    setArmed(s, true);
    const stale = {
      id: "stale-buy",
      side: "buy" as const,
      price: 382.31,
      qty: 0.2,
      notional: 76.46,
      placedAt: 1,
      mine: true,
      holdUntilFill: true,
    };
    const live = (mark: number, orders: typeof s.orders = []) =>
      liveAccount({
        equity: 10_000,
        position: { size: 2, entry: 370 },
        positionNotional: 2 * mark,
        orders,
      });
    step(s, { now: 10_000, mark: 392.3, live: live(392.3, [stale]) });
    assert.equal(s.impulse, "buy");
    assert.ok(s.orders.some((o) => o.id === "stale-buy"), "the up leg keeps its unfilled buy bunch");
    step(s, { now: 12_000, mark: 388.5, live: live(388.5) });
    assert.equal(s.impulse, "none");
    const buy = s.orders.find((o) => o.side === "buy" && o.holdUntilFill && Math.abs(o.price - 382.31) < 0.05);
    assert.ok(buy, "the rally traded above 382.31, not through the buy, so the buy comes back");
    assert.ok(Math.abs(buy.qty - 0.2) < 0.01, `the bunch size stays, got ${buy?.qty}`);
    const sell = s.orders.find((o) => o.side === "sell" && o.holdUntilFill);
    assert.ok(sell && Math.abs(sell.price - 388.5) < 0.2, `the up cool still places its sell, got ${sell?.price}`);
    const fresh = baseQty(sell!.price, 25, TSLA.sizeDecimals);
    const tickets = Math.round(sell!.qty / fresh);
    assert.ok(Math.abs(sell!.qty - tickets * fresh) < 0.02, "the buy stays a buy — it is not added to the sell");
  });

  it("a buy left above the market is summed, not put back", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 8000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 4, entry: 138 };
    setArmed(s, true);
    const above = {
      id: "above-buy",
      side: "buy" as const,
      price: 139.4,
      qty: 0.3,
      notional: 42,
      placedAt: 1,
      mine: true,
      holdUntilFill: true,
    };
    const live = (mark: number, orders: typeof s.orders = []) =>
      liveAccount({
        equity: 8000,
        position: { size: 4, entry: 138 },
        positionNotional: 4 * mark,
        orders,
      });
    step(s, { now: 10_000, mark: 136, live: live(136, [above]) });
    assert.equal(s.impulse, "sell");
    step(s, { now: 12_000, mark: 137, live: live(137) });
    assert.equal(s.impulse, "none");
    assert.ok(!s.orders.some((o) => Math.abs(o.price - 139.4) < 0.05), "139.40 is above the mark, putting it back would fill now");
    const buy = s.orders.find((o) => o.holdUntilFill && o.side === "buy");
    assert.ok(buy && Math.abs(buy.price - 137) < 0.05, "the down leg ended down, so the size joins the new extreme");
    const fresh = baseQty(137, 25, SPCX.sizeDecimals);
    assert.ok(buy!.qty > fresh + 0.2);
  });

  it("a bunch 5 levels out is not canceled until the mark is within 2", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 8000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 4, entry: 138 };
    setArmed(s, true);
    const parkedBuy = {
      id: "deep-buy",
      side: "buy" as const,
      price: 130,
      qty: 0.19,
      notional: 25,
      placedAt: 1,
      mine: true,
      holdUntilFill: true,
    };
    const live = (mark: number, orders: typeof s.orders) =>
      liveAccount({
        equity: 8000,
        position: { size: 4, entry: 138 },
        positionNotional: 4 * mark,
        orders,
      });
    step(s, { now: 10_000, mark: 143.5, live: live(143.5, [parkedBuy]) });
    assert.equal(s.impulse, "buy");
    assert.ok(s.orders.some((o) => o.id === "deep-buy"), "130 is about 20 levels under 143.5, so the buy stays");
    assert.ok(!s.actions.some((a) => a.type === "cancel" && a.orderId === "deep-buy"));
    step(s, { now: 12_000, mark: 142.4, live: live(142.4, [parkedBuy]) });
    assert.equal(s.impulse, "none");
    assert.ok(
      s.orders.some((o) => o.id === "deep-buy" && Math.abs(o.price - 130) < 1e-6),
      "the rally never traded 130, and the mark is still far, so it is not moved",
    );
    const sell = s.orders.find((o) => o.holdUntilFill && o.side === "sell");
    assert.ok(sell && Math.abs(sell.price - 142.4) < 0.05, "the cool still places its sell");
  });

  it("an up leg keeps buys and a sell 5 levels up; a down leg keeps sells and a buy 5 levels down", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 8000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.position = { size: 4, entry: 138 };
    setArmed(s, true);
    const live = (mark: number, orders: GridOrder[]) =>
      liveAccount({
        equity: 8000,
        position: { size: 4, entry: 138 },
        positionNotional: 4 * mark,
        orders,
      });
    const buy = { id: "near-buy", side: "buy" as const, price: 141, qty: 0.17, notional: 24, placedAt: 1, mine: true, holdUntilFill: true };
    const nearSell = { id: "near-sell", side: "sell" as const, price: 142.2, qty: 0.17, notional: 24, placedAt: 1, mine: true, holdUntilFill: true };
    const farSell = { id: "far-sell", side: "sell" as const, price: 146, qty: 0.17, notional: 25, placedAt: 1, mine: true, holdUntilFill: true };
    step(s, { now: 10_000, mark: 142, live: live(142, [buy, nearSell, farSell]) });
    assert.equal(s.impulse, "buy");
    assert.ok(s.orders.some((o) => o.id === "near-buy"), "up leg keeps the unfilled buy");
    assert.ok(s.orders.some((o) => o.id === "far-sell"), "a sell 5 levels above stays");
    assert.ok(!s.orders.some((o) => o.id === "near-sell"), "a nearer sell is parked");
    assert.ok(s.openHolds.some((t) => t.parked && t.side === "sell" && Math.abs(t.price - 142.2) < 0.05));
    const downSell = { id: "down-sell", side: "sell" as const, price: 137, qty: 0.17, notional: 24, placedAt: 1, mine: true, holdUntilFill: true };
    const nearBuy = { id: "down-near-buy", side: "buy" as const, price: 135, qty: 0.18, notional: 24, placedAt: 1, mine: true, holdUntilFill: true };
    const farBuy = { id: "down-far-buy", side: "buy" as const, price: 130, qty: 0.19, notional: 25, placedAt: 1, mine: true, holdUntilFill: true };
    const down = createInitialState({ market: SPCX, startingEquity: 8000 });
    down.lastFillPrice = 140;
    down.lastFillAt = 1;
    down.position = { size: 4, entry: 138 };
    setArmed(down, true);
    step(down, { now: 10_000, mark: 136, live: live(136, [downSell, nearBuy, farBuy]) });
    assert.equal(down.impulse, "sell");
    assert.ok(down.orders.some((o) => o.id === "down-sell"), "down leg keeps the unfilled sell");
    assert.ok(down.orders.some((o) => o.id === "down-far-buy"), "a buy 5 levels below stays");
    assert.ok(!down.orders.some((o) => o.id === "down-near-buy"), "a nearer buy is parked");
  });

  it("unreached order is put back and a new bunch opens at the price that was reached", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 8000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 4, entry: 138 };
    setArmed(s, true);
    const deep = {
      id: "deep-buy",
      side: "buy" as const,
      price: 130,
      qty: 0.19,
      notional: 25,
      placedAt: 1,
      mine: true,
      holdUntilFill: true,
    };
    const live = (mark: number, orders: typeof s.orders) =>
      liveAccount({
        equity: 8000,
        position: { size: 4, entry: 138 },
        positionNotional: 4 * mark,
        orders,
      });
    step(s, { now: 10_000, mark: 136, live: live(136, [deep]) });
    assert.equal(s.impulse, "sell");
    step(s, { now: 12_000, mark: 137, live: live(137, []) });
    assert.equal(s.impulse, "none");
    const buys = s.orders.filter((o) => o.holdUntilFill && o.side === "buy");
    assert.ok(buys.some((o) => Math.abs(o.price - 130) < 1e-6), "130 was never traded, so that buy comes back");
    assert.ok(buys.some((o) => Math.abs(o.price - 137) < 0.05), "and the cool opens its own buy");
    assert.equal(buys.length, 2);
  });

  it("outside one level, an unreached bunch comes back beside the new cool order", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 8000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 4, entry: 138 };
    setArmed(s, true);
    const near = {
      id: "near-buy",
      side: "buy" as const,
      price: 136,
      qty: 0.19,
      notional: 25,
      placedAt: 1,
      mine: true,
      holdUntilFill: true,
    };
    const live = (mark: number, orders: typeof s.orders) =>
      liveAccount({
        equity: 8000,
        position: { size: 4, entry: 138 },
        positionNotional: 4 * mark,
        orders,
      });
    step(s, { now: 10_000, mark: 136.8, live: live(136.8, [near]) });
    assert.equal(s.impulse, "sell");
    step(s, { now: 12_000, mark: 137.8, live: live(137.8, []) });
    assert.equal(s.impulse, "none");
    const buys = s.orders.filter((o) => o.holdUntilFill && o.side === "buy");
    assert.equal(buys.length, 2, "136 was not traded and is outside one 0.50% level of 137.8");
    assert.ok(buys.some((o) => Math.abs(o.price - 136) < 1e-6), "the old buy is restored, not summed");
    const freshOne = buys.find((o) => Math.abs(o.price - 137.8) < 0.05);
    assert.ok(freshOne);
    assert.ok(freshOne.qty > 0.19 * 1.5, "the new bunch is the full levels, and the far 0.19 is not inside it");
  });

  it("a bunch before the market adds onto the new order at the market", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 8000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 4, entry: 138 };
    setArmed(s, true);
    const old = {
      id: "near-buy",
      side: "buy" as const,
      price: 138.95,
      qty: 0.3,
      notional: 41.7,
      placedAt: 1,
      mine: true,
      holdUntilFill: true,
    };
    const live = (mark: number, orders: typeof s.orders) =>
      liveAccount({
        equity: 8000,
        position: { size: 4, entry: 138 },
        positionNotional: 4 * mark,
        orders,
      });
    const low = 138.2;
    step(s, { now: 10_000, mark: low, live: live(low, [old]) });
    assert.equal(s.impulse, "sell");
    const back = roundPrice(low * SPCX.defaultFactor, SPCX.priceDecimals);
    step(s, { now: 12_000, mark: back, live: live(back, []) });
    assert.equal(s.impulse, "none");
    const buys = s.orders.filter((o) => o.holdUntilFill && o.side === "buy");
    assert.equal(buys.length, 1);
    assert.ok(Math.abs(buys[0]!.price - back) < 0.02, "138.95 is above the mark, so the order stays at the market");
    const fresh = baseQty(back, 25, SPCX.sizeDecimals);
    assert.ok(buys[0]!.qty > fresh + 0.2, "the old 0.30 is still added");
  });

  it("an unreached bunch farther past the market takes the price", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 8000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 4, entry: 138 };
    setArmed(s, true);
    const old = {
      id: "deep-buy",
      side: "buy" as const,
      price: 141.5,
      qty: 0.3,
      notional: 42,
      placedAt: 1,
      mine: true,
      holdUntilFill: true,
    };
    const live = (mark: number, orders: typeof s.orders = []) =>
      liveAccount({
        equity: 8000,
        position: { size: 4, entry: 138 },
        positionNotional: 4 * mark,
        orders,
      });
    step(s, { now: 10_000, mark: 136, live: live(136, [old]) });
    assert.equal(s.impulse, "sell");
    step(s, { now: 12_000, mark: 142, live: live(142) });
    assert.equal(s.impulse, "buy", "the bounce through the trigger switches");
    const buys = s.orders.filter((o) => o.holdUntilFill && o.side === "buy");
    assert.equal(buys.length, 1);
    assert.ok(Math.abs(buys[0]!.price - 141.5) < 0.02, "141.50 is below the mark and farther than the new buy");
    const fresh = baseQty(142, 25, SPCX.sizeDecimals);
    assert.ok(buys[0]!.qty > fresh + 0.2);
  });

  it("an unreached bunch already before the market joins the new order", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 8000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 4, entry: 138 };
    setArmed(s, true);
    const old = {
      id: "through-buy",
      side: "buy" as const,
      price: 142.4,
      qty: 0.3,
      notional: 42.7,
      placedAt: 1,
      mine: true,
      holdUntilFill: true,
    };
    const live = (mark: number, orders: typeof s.orders = []) =>
      liveAccount({
        equity: 8000,
        position: { size: 4, entry: 138 },
        positionNotional: 4 * mark,
        orders,
      });
    step(s, { now: 10_000, mark: 136, live: live(136, [old]) });
    step(s, { now: 12_000, mark: 142, live: live(142) });
    assert.equal(s.impulse, "buy");
    const buys = s.orders.filter((o) => o.holdUntilFill && o.side === "buy");
    assert.equal(buys.length, 1);
    assert.ok(Math.abs(buys[0]!.price - 141.99) < 0.02, "142.40 is above the mark, so it does not take the price");
    assert.ok(!s.orders.some((o) => Math.abs(o.price - 142.4) < 0.02));
    const fresh = baseQty(142, 25, SPCX.sizeDecimals);
    assert.ok(buys[0]!.qty > fresh + 0.2);
  });

  it("impulse cool bunch and ±1 ignore nearby leftover holds (same-rung only)", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 8000 });
    const last = 140;
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.highestLvl = last;
    s.position = { size: 5, entry: 138 };
    const t0 = 10_000;
    const leftover = {
      id: "leftover-sell",
      side: "sell" as const,
      price: 144.5,
      qty: 0.05,
      notional: 7.2,
      placedAt: t0,
      mine: true,
    };
    s.holdIds = ["leftover-sell"];
    s.markHistory = [
      { t: t0, p: 140 },
      { t: t0 + 50_000, p: 145 },
    ];
    setArmed(s, true);
    step(s, {
      now: t0 + 50_000,
      mark: 145,
      live: liveAccount({
        equity: 10_000,
        position: { size: 5, entry: 138 },
        positionNotional: 725,
        orders: [leftover],
      }),
    });
    assert.equal(s.impulse, "buy");
    const mid = 143.9;
    step(s, {
      now: t0 + 52_000,
      mark: mid,
      live: liveAccount({
        equity: 10_000,
        position: { size: 5, entry: 138 },
        positionNotional: 725,
        orders: [leftover],
      }),
    });
    assert.equal(s.impulse, "none");
    const replaced = s.orders.filter((o) => o.holdUntilFill && o.side === "sell" && !o.impulseProbe);
    assert.equal(replaced.length, 1, "one sell");
    assert.ok(Math.abs(replaced[0]!.price - 143.91) < 0.02, "144.50 was traded through, so the size joins the sell at the market");
    assert.ok(replaced[0]!.qty > leftover.qty, "the old size is added to the new ticket");
    assert.ok(!s.orders.some((o) => o.impulseProbe), "the up leg does not leave a probe");
  });

  it("a full sleeve on a sell impulse does not force a clip while the total has room", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 500 });
    s.lastFillPrice = 130;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.impulseAnchor = 140;
    s.highestLvl = 150;
    s.position = { size: 11, entry: 138 };
    setArmed(s, true);
    const live = (size: number, mark: number) =>
      liveAccount({
        equity: 500,
        position: { size, entry: 138 },
        positionNotional: size * mark,
        orders: [],
      });
    step(s, { now: 10_000, mark: 136, live: live(11, 136) });
    assert.equal(s.impulse, "sell");
    assert.ok(buyUsedUsd(s) >= buyCapUsd(s));
    assert.ok(underTotalCap(s, 25));
    assert.ok(!s.actions.some((a) => a.type === "place" && a.why.includes("cap-relief")), "a fat card is not force-sold");
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "buy"), "the down leg keeps the sell, it does not buy until the leg ends");
  });

  it("an up impulse keeps one unfilled buy and the cool counts from the last fill", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 20_000 });
    const origin = 140;
    s.lastFillPrice = origin;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.position = { size: 10, entry: 138 };
    s.buyLots = [{ price: 138, qty: 10 }];
    setArmed(s, true);
    const sell = roundPrice(origin * SPCX.defaultFactor ** 2, SPCX.priceDecimals);
    const buy = downLevel(origin, SPCX.defaultFactor, SPCX.priceDecimals);
    const live = (mark: number, orders: GridOrder[], size = 10) =>
      liveAccount({
        equity: 20_000,
        position: { size, entry: 138 },
        positionNotional: size * mark,
        orders,
      });
    const resting = [
      { id: "bid", side: "buy" as const, price: buy, qty: 0.17, notional: 24, placedAt: 1, mine: true },
      { id: "ask", side: "sell" as const, price: sell, qty: 0.1, notional: 14, placedAt: 1, mine: true },
    ];
    const mark = roundPrice(origin * SPCX.defaultFactor ** 3.2, SPCX.priceDecimals);
    step(s, { now: 10_000, mark, live: live(mark, resting) });
    assert.equal(s.impulse, "buy");
    assert.ok(mark > sell, "the sell is behind the up leg");
    const kept = s.orders.filter((o) => o.side === "buy" && !o.holdUntilFill);
    assert.equal(kept.length, 1, "the up leg keeps the buy");
    assert.ok(Math.abs(kept[0]!.price - buy) < 0.02);
    assert.equal(s.orders.filter((o) => o.side === "sell" && !o.holdUntilFill).length, 0);
    const keptBid = s.orders.find((o) => o.side === "buy" && !o.holdUntilFill);
    assert.ok(keptBid);
    const cooled = roundPrice(mark / SPCX.defaultFactor, SPCX.priceDecimals);
    step(s, { now: 20_000, mark: cooled, live: live(cooled, [keptBid]) });
    assert.equal(s.impulse, "none");
    assert.ok(cooled > buy, "the kept buy was not reached");
    assert.ok(
      s.actions.some((a) => a.type === "cancel" && a.why === "impulse end — leftover ±1"),
      "the unfilled buy is removed when the leg ends",
    );
    const bunch = s.orders.find((o) => o.holdUntilFill && o.side === "sell");
    assert.ok(bunch, "the cool still places the bunch");
    const two = baseQty(bunch!.price, 50, SPCX.sizeDecimals);
    assert.ok(Math.abs(bunch!.qty - two) / two < 0.25, `bunch counted to the cool, got ${bunch?.qty} vs ${two}`);
  });

  it("a filled kept ±1 is the bunch origin, and no full level means restore only", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 20_000 });
    const origin = 140;
    s.lastFillPrice = origin;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.position = { size: 10, entry: 138 };
    s.buyLots = [{ price: 138, qty: 10 }];
    setArmed(s, true);
    const buy = roundPrice(140.8, SPCX.priceDecimals);
    const live = (mark: number, orders: GridOrder[], size = 10) =>
      liveAccount({
        equity: 20_000,
        position: { size, entry: 138 },
        positionNotional: size * mark,
        orders,
      });
    const bid = { id: "bid", side: "buy" as const, price: buy, qty: 0.17, notional: 24, placedAt: 1, mine: true };
    const mark = roundPrice(origin * 1.009, SPCX.priceDecimals);
    step(s, { now: 10_000, mark, live: live(mark, [bid]) });
    assert.equal(s.impulse, "buy");
    assert.ok(mark > buy);
    assert.equal(s.orders.filter((o) => o.side === "buy" && !o.holdUntilFill).length, 1);
    const cooled = roundPrice(mark / SPCX.defaultFactor, SPCX.priceDecimals);
    assert.ok(cooled < buy, "one level back trades through the kept buy");
    step(s, { now: 20_000, mark: cooled, live: live(cooled, [], 10.17) });
    assert.ok(
      s.impulseLegOrigin != null && Math.abs(s.impulseLegOrigin - buy) < 0.02,
      `bunch counts from the filled buy, got ${s.impulseLegOrigin}`,
    );
    assert.equal(s.impulse, "none");
    assert.ok(!s.orders.some((o) => o.holdUntilFill), "no full level past that fill, so no bunch");
    assert.ok(
      s.logs.some((l) => l.message.includes("did not move a full level")),
      "restore the ±1 instead",
    );
    const back = s.orders.find((o) => o.side === "buy" && !o.holdUntilFill);
    assert.ok(back && back.price < cooled, `±1 buy restored, got ${back?.price}`);
  });

  it("a no-move cool leaves a ±1 that is already on the restore rung", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 20_000 });
    const origin = 140;
    s.lastFillPrice = origin;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.position = { size: 10, entry: 138 };
    s.buyLots = [{ price: 138, qty: 10 }];
    setArmed(s, true);
    const buy = roundPrice(140.8, SPCX.priceDecimals);
    const live = (mark: number, orders: GridOrder[], size = 10) =>
      liveAccount({
        equity: 20_000,
        position: { size, entry: 138 },
        positionNotional: size * mark,
        orders,
      });
    const bid = { id: "bid", side: "buy" as const, price: buy, qty: 0.17, notional: 24, placedAt: 1, mine: true };
    const mark = roundPrice(origin * 1.009, SPCX.priceDecimals);
    step(s, { now: 10_000, mark, live: live(mark, [bid]) });
    const cooled = roundPrice(mark / SPCX.defaultFactor, SPCX.priceDecimals);
    const buyAt = downLevel(buy, SPCX.defaultFactor, SPCX.priceDecimals);
    const sellAt = levelsFromAnchor(buy, SPCX, SPCX.defaultFactor).sell;
    const resting = [
      { id: "back-bid", side: "buy" as const, price: buyAt, qty: 0.17, notional: 24, placedAt: 1, mine: true },
      { id: "back-ask", side: "sell" as const, price: sellAt, qty: 0.17, notional: 24, placedAt: 1, mine: true },
    ];
    step(s, { now: 20_000, mark: cooled, live: live(cooled, resting, 10.17) });
    assert.equal(s.impulse, "none");
    assert.ok(!s.orders.some((o) => o.holdUntilFill), "no bunch");
    assert.ok(s.orders.some((o) => o.id === "back-bid"));
    assert.ok(s.orders.some((o) => o.id === "back-ask"));
    assert.ok(
      !s.actions.some((a) => a.type === "cancel" && (a.orderId === "back-bid" || a.orderId === "back-ask")),
      "an order already on the restore rung is not canceled",
    );
  });

  it("counts to the end price, and the next leg starts at that integer level", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 20_000 });
    const origin = 140;
    s.lastFillPrice = origin;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.position = { size: 20, entry: 138 };
    s.buyLots = [{ price: 138, qty: 20 }];
    setArmed(s, true);
    const live = (mark: number, orders: GridOrder[] = [], size = 20) =>
      liveAccount({
        equity: 20_000,
        position: { size, entry: 138 },
        positionNotional: size * mark,
        orders,
      });
    const high = 144.25;
    const end = 142.96;
    step(s, { now: 10_000, mark: high, live: live(high) });
    assert.equal(s.impulse, "buy");
    step(s, { now: 20_000, mark: end, live: live(end, s.orders.filter((o) => o.mine !== false)) });
    assert.equal(s.impulse, "sell", "0.89% back from 144.25 switches");
    const bunch = s.orders.find((o) => o.holdUntilFill && o.side === "sell");
    assert.ok(bunch, "switch places the sell bunch at the end");
    const four = baseQty(bunch!.price, 100, SPCX.sizeDecimals);
    const six = baseQty(bunch!.price, 150, SPCX.sizeDecimals);
    assert.ok(Math.abs(bunch!.qty - four) / four < 0.15, `4 tickets to 142.96, not 6 to the high, got ${bunch?.qty}`);
    assert.ok(Math.abs(bunch!.qty - four) < Math.abs(bunch!.qty - six));
    const level4 = roundPrice(origin * SPCX.defaultFactor ** 4, SPCX.priceDecimals);
    const level5 = levelsFromAnchor(level4, SPCX, SPCX.defaultFactor).sell;
    assert.ok(s.lastBunchPrice != null && Math.abs(s.lastBunchPrice - level4) < 0.02, `stored level is 4, not the bunch, got ${s.lastBunchPrice}`);
    assert.ok(Math.abs(bunch!.price - level4) > 0.05, "the bunch order sits at the mark, not on the level");
    const fade = s.orders.find((o) => o.side === "sell" && !o.holdUntilFill);
    assert.ok(fade && Math.abs(fade.price - level5) < 0.05, `sell ±1 on level 5, got ${fade?.price} want ${level5}`);
    assert.equal(s.orders.filter((o) => o.side === "buy" && !o.holdUntilFill).length, 0, "the new down leg does not buy");
    const low = roundPrice(136.5 / SPCX.defaultFactor, SPCX.priceDecimals);
    const book = s.orders.filter((o) => o.mine !== false);
    step(s, { now: 30_000, mark: low, live: live(low, book) });
    assert.equal(s.impulse, "sell");
    step(s, { now: 40_000, mark: 136.5, live: live(136.5, s.orders.filter((o) => o.mine !== false)) });
    assert.equal(s.impulse, "none");
    assert.ok(
      s.impulseLegOrigin != null && Math.abs(s.impulseLegOrigin - level4) < 0.02,
      `next count starts at level 4, got ${s.impulseLegOrigin} want ${level4}`,
    );
    const next = s.orders.find((o) => o.holdUntilFill && o.side === "buy" && Math.abs(o.price - 136.5) < 0.05);
    assert.ok(next, "the down leg places its buy bunch at the end");
    const nine = baseQty(next!.price, 225, SPCX.sizeDecimals);
    const five = baseQty(next!.price, 125, SPCX.sizeDecimals);
    assert.ok(Math.abs(next!.qty - nine) / nine < 0.15, `9 tickets from level 4, got ${next?.qty} vs ${nine}`);
    assert.ok(Math.abs(next!.qty - nine) < Math.abs(next!.qty - five), "not counted from 140");
    assert.ok(
      s.lastBunchPrice != null && Math.abs(s.lastBunchPrice - level4) < 0.02,
      `a cool bunch does not replace the switch level, got ${s.lastBunchPrice}`,
    );
    assert.equal(
      s.openHolds.find((t) => t.side === "buy" && Math.abs(t.price - 136.5) < 0.05)?.switchLevel,
      undefined,
      "the cool bunch is not a switch bunch",
    );
  });

  it("a short switch counts an unfilled bunch level as filled and restores only the missing ±1", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 20_000 });
    const origin = 140;
    s.lastFillPrice = origin;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.position = { size: 20, entry: 138 };
    s.buyLots = [{ price: 138, qty: 20 }];
    setArmed(s, true);
    const live = (mark: number, orders: GridOrder[] = [], size = 20) =>
      liveAccount({
        equity: 20_000,
        position: { size, entry: 138 },
        positionNotional: size * mark,
        orders,
      });
    step(s, { now: 10_000, mark: 144.25, live: live(144.25) });
    step(s, { now: 20_000, mark: 142.96, live: live(142.96, s.orders.filter((o) => o.mine !== false)) });
    const level4 = roundPrice(origin * SPCX.defaultFactor ** 4, SPCX.priceDecimals);
    const bunch = s.orders.find((o) => o.holdUntilFill && o.side === "sell");
    assert.ok(bunch, "the first switch left an unfilled sell bunch");
    step(s, { now: 30_000, mark: 141.2, live: live(141.2, s.orders.filter((o) => o.mine !== false)) });
    assert.equal(s.impulse, "sell");
    const back = 142.44;
    step(s, { now: 40_000, mark: back, live: live(back, s.orders.filter((o) => o.mine !== false)) });
    assert.equal(s.impulse, "buy", "the bounce switches before one full level from the bunch level");
    assert.ok(
      s.logs.some((l) => l.message.includes("unfilled bunch level counts as filled")),
      "the open bunch level is counted as the fill",
    );
    assert.ok(s.lastFillPrice != null && Math.abs(s.lastFillPrice - level4) < 0.02, `level 4 counts as filled, got ${s.lastFillPrice}`);
    assert.equal(s.lastFillSide, "sell", "the unfilled switch bunch keeps its sell side");
    assert.ok(!s.orders.some((o) => o.holdUntilFill && Math.abs(o.price - back) < 0.05), "no new bunch for a short switch");
    assert.ok(s.orders.some((o) => o.holdUntilFill && o.side === "sell"), "the unfilled bunch stays");
    const buyAt = downLevel(level4, SPCX.defaultFactor, SPCX.priceDecimals);
    const restored = s.orders.find((o) => o.side === "buy" && !o.holdUntilFill);
    assert.ok(restored && Math.abs(restored.price - buyAt) < 0.05, `missing buy is one level under the bunch level, got ${restored?.price} want ${buyAt}`);
    assert.equal(s.orders.filter((o) => o.side === "sell" && !o.holdUntilFill).length, 0, "the new up leg does not keep a sell");
  });

  it("a filled bunch still counts from the integer level", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 20_000 });
    const origin = 140;
    s.lastFillPrice = origin;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.position = { size: 20, entry: 138 };
    s.buyLots = [{ price: 138, qty: 20 }];
    setArmed(s, true);
    const live = (mark: number, orders: GridOrder[] = [], size = 20) =>
      liveAccount({
        equity: 20_000,
        position: { size, entry: 138 },
        positionNotional: size * mark,
        orders,
      });
    step(s, { now: 10_000, mark: 144.25, live: live(144.25) });
    step(s, { now: 20_000, mark: 142.96, live: live(142.96, s.orders.filter((o) => o.mine !== false)) });
    const bunch = s.orders.find((o) => o.holdUntilFill && o.side === "sell");
    assert.ok(bunch);
    const level4 = roundPrice(origin * SPCX.defaultFactor ** 4, SPCX.priceDecimals);
    const kept = s.orders.filter((o) => o.id !== bunch!.id && o.mine !== false);
    step(s, { now: 25_000, mark: 142.4, live: live(142.4, kept, 20 - bunch!.qty) });
    assert.equal(s.impulse, "sell");
    assert.ok(s.lastBunchPrice != null && Math.abs(s.lastBunchPrice - level4) < 0.02, `a bunch fill does not move the level, got ${s.lastBunchPrice}`);
    const low = roundPrice(136.5 / SPCX.defaultFactor, SPCX.priceDecimals);
    step(s, { now: 30_000, mark: low, live: live(low, s.orders.filter((o) => o.mine !== false), s.position.size) });
    step(s, { now: 40_000, mark: 136.5, live: live(136.5, s.orders.filter((o) => o.mine !== false), s.position.size) });
    assert.equal(s.impulse, "none");
    assert.ok(
      s.impulseLegOrigin != null && Math.abs(s.impulseLegOrigin - level4) < 0.02,
      `still level 4 after the bunch filled, got ${s.impulseLegOrigin}`,
    );
    const next = s.orders.find((o) => o.holdUntilFill && o.side === "buy" && Math.abs(o.price - 136.5) < 0.05);
    const nine = baseQty(next!.price, 225, SPCX.sizeDecimals);
    assert.ok(next && Math.abs(next.qty - nine) / nine < 0.15, `9 tickets from level 4, got ${next?.qty}`);
  });

  it("a filled fade ±1 counts from that level", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 20_000 });
    const origin = 140;
    s.lastFillPrice = origin;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.position = { size: 20, entry: 138 };
    s.buyLots = [{ price: 138, qty: 20 }];
    setArmed(s, true);
    const live = (mark: number, orders: GridOrder[] = [], size = 20) =>
      liveAccount({
        equity: 20_000,
        position: { size, entry: 138 },
        positionNotional: size * mark,
        orders,
      });
    step(s, { now: 10_000, mark: 144.25, live: live(144.25) });
    step(s, { now: 20_000, mark: 142.96, live: live(142.96, s.orders.filter((o) => o.mine !== false)) });
    const level4 = roundPrice(origin * SPCX.defaultFactor ** 4, SPCX.priceDecimals);
    const level5 = levelsFromAnchor(level4, SPCX, SPCX.defaultFactor).sell;
    const fade = s.orders.find((o) => o.side === "sell" && !o.holdUntilFill);
    assert.ok(fade && Math.abs(fade.price - level5) < 0.05);
    const kept = s.orders.filter((o) => o.id !== fade!.id && o.mine !== false);
    step(s, { now: 25_000, mark: 142.4, live: live(142.4, kept, 20 - fade!.qty) });
    assert.equal(s.impulse, "sell");
    assert.ok(s.legGridFill != null && Math.abs(s.legGridFill - level5) < 0.02, `fade fill is level 5, got ${s.legGridFill}`);
    const low = roundPrice(136.5 / SPCX.defaultFactor, SPCX.priceDecimals);
    step(s, { now: 30_000, mark: low, live: live(low, s.orders.filter((o) => o.mine !== false), s.position.size) });
    step(s, { now: 40_000, mark: 136.5, live: live(136.5, s.orders.filter((o) => o.mine !== false), s.position.size) });
    assert.equal(s.impulse, "none");
    assert.ok(
      s.impulseLegOrigin != null && Math.abs(s.impulseLegOrigin - level5) < 0.02,
      `count starts at level 5, got ${s.impulseLegOrigin} want ${level5}`,
    );
    const next = s.orders.find((o) => o.holdUntilFill && o.side === "buy" && Math.abs(o.price - 136.5) < 0.05);
    const ten = baseQty(next!.price, 250, SPCX.sizeDecimals);
    const nine = baseQty(next!.price, 225, SPCX.sizeDecimals);
    assert.ok(next && Math.abs(next.qty - ten) / ten < 0.15, `about 10 tickets from level 5, got ${next?.qty} vs ${ten}`);
    assert.ok(next && Math.abs(next.qty - ten) < Math.abs(next.qty - nine), "not the 9 from level 4");
  });

  it("a cool sells one level above the integer level, not a second price inside that level", () => {
    const s = createInitialState({ market: BTC, startingEquity: 20_000, orderNotional: 25 });
    s.lastFillPrice = 50860.6;
    s.lastFillSide = "sell";
    s.lastFillAt = 1;
    s.position = { size: 0.004, entry: 49000 };
    setArmed(s, true);
    const live = (mark: number, orders: GridOrder[] = [], size = 0.004) =>
      liveAccount({
        equity: 20_000,
        position: { size, entry: 49000 },
        positionNotional: size * mark,
        orders,
      });
    step(s, { now: 10_000, mark: 50880, live: live(50880) });
    step(s, { now: 20_000, mark: 52100, live: live(52100, s.orders.filter((o) => o.mine !== false)) });
    step(s, { now: 30_000, mark: 51350, live: live(51350, s.orders.filter((o) => o.mine !== false)) });
    const bunch = s.orders.find((o) => o.holdUntilFill && o.side === "sell");
    const fades = s.orders.filter((o) => o.side === "sell" && !o.holdUntilFill);
    assert.ok(bunch, "the cool places one bunch");
    assert.equal(fades.length, 1, "one sell beside the bunch, not three inside the level");
    const level = s.lastBunchPrice ?? 0;
    const fadePx = levelsFromAnchor(level, BTC, BTC.defaultFactor).sell;
    assert.ok(Math.abs(fades[0]!.price - fadePx) < 0.05, `sell is the 1.1 take-profit ${fadePx}, got ${fades[0]?.price}`);
    assert.equal(validLevels(s).sell, fadePx);
    const book = s.orders.filter((o) => o.mine !== false);
    step(s, { now: 33_000, mark: 51350, live: live(51350, book) });
    assert.equal(s.orders.filter((o) => o.side === "sell" && !o.holdUntilFill).length, 1);
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "sell"), "the same level is not placed again");
    assert.ok(!s.actions.some((a) => a.type === "cancel" && a.side === "sell"), "the filter does not cancel the take-profit");
  });

  it("a cool does not force a clip onto the bunch just because the sleeve is full", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 500 });
    s.lastFillPrice = 130;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.impulseAnchor = 140;
    s.highestLvl = 150;
    s.position = { size: 11, entry: 138 };
    const bunch = {
      id: "bunch-132",
      side: "buy" as const,
      price: 132,
      qty: 0.2,
      notional: 26.4,
      placedAt: 1,
      mine: true,
      holdUntilFill: true,
    };
    s.openHolds = [{ side: "buy", price: 132, qty: 0.2 }];
    s.holdIds = ["bunch-132"];
    setArmed(s, true);
    const live = (size: number, mark: number, orders: typeof s.orders) =>
      liveAccount({
        equity: 500,
        position: { size, entry: 138 },
        positionNotional: size * mark,
        orders,
      });
    step(s, { now: 10_000, mark: 136, live: live(11, 136, [bunch]) });
    assert.ok(buyUsedUsd(s) >= buyCapUsd(s));
    assert.ok(!s.actions.some((a) => a.type === "place" && a.why.includes("cap-relief")));
  });

  it("arms ETH from last fill with no 50s history", () => {
    const s = createInitialState({ market: ETH, startingEquity: 20_000 });
    s.lastFillPrice = 2640;
    s.lastFillAt = 1;
    s.position = { size: 0.3, entry: 2640 };
    setArmed(s, true);
    step(s, {
      now: 5_000,
      mark: 2423,
      live: liveAccount({
        equity: 20_000,
        position: { size: 0.3, entry: 2640 },
        positionNotional: 0.3 * 2423,
        orders: [],
      }),
    });
    assert.equal(s.impulse, "sell");
    assert.ok(s.markHistory.length < 5);
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "sell" && a.why.includes("cap-relief")));
  });

  it("a card over its sleeve still buys while the total has room", () => {
    const s = createInitialState({ market: XAU, startingEquity: 4000 });
    const cap = buyCapUsd(s);
    const mark = 3728;
    const size = (cap + 20) / mark;
    s.position = { size, entry: 3000 };
    s.lastFillPrice = 4056;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.highestLvl = 4056;
    setArmed(s, true);
    const live = (px: number, orders: GridOrder[]) =>
      liveAccount({
        equity: 4000,
        position: { size, entry: 3000 },
        positionNotional: size * px,
        orders,
      });
    step(s, { now: 10_000, mark, live: live(mark, []) });
    assert.equal(s.impulse, "sell");
    assert.ok(buyUsedUsd(s) >= cap, "over its own sleeve");
    assert.ok(underTotalCap(s, 25), "total still open");
    assert.ok(!s.actions.some((a) => a.type === "place" && a.why.includes("cap-relief")), "a fat card is not force-sold on the way down");
    assert.ok(!s.logs.some((l) => l.message.includes("sleeve full")), "the sleeve is not the stop");
  });

  it("harvest sell at/above highest_lvl is 25% of ticket floored at $13, scales with $/lvl", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 5000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 8, entry: 138 };
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 140.1,
      live: liveAccount({
        equity: 2000,
        position: { size: 8, entry: 138 },
        positionNotional: 1120,
        orders: [],
      }),
    });
    const sell = s.actions.find((a) => a.type === "place" && a.side === "sell");
    assert.ok(sell);
    assert.ok(sell.qty * sell.price >= 13 - 0.5);
    assert.ok(sell.qty * sell.price < 16);

    setOrderNotional(s, 80);
    s.actions = [];
    s.orders = [];
    s.cancelledIds = [];
    step(s, {
      now: 4_000,
      mark: 140.1,
      live: liveAccount({
        equity: 2000,
        position: { size: 8, entry: 138 },
        positionNotional: 1120,
        orders: [],
      }),
    });
    const sell2 = s.actions.find((a) => a.type === "place" && a.side === "sell");
    assert.ok(sell2);
    assert.ok(sell2.qty * sell2.price >= 20 - 1);
  });

  it("TSLA uses 0.75% factor and same accumulate cap", () => {
    assert.equal(TSLA.defaultFactor, 1.0075);
    assert.equal(TSLA.tpSteps, 1.1);
    assert.equal(TSLA.impulseCoolPct, 0.525);
    assert.equal(TSLA.proximityMinPct, 0.9375);
    assert.equal(TSLA.proximityMult, 1.25);
    const p = 350;
    assert.equal(upLevel(p, TSLA.defaultFactor, TSLA.priceDecimals), roundPrice(p * 1.0075, 2));
    assert.equal(levelsFromAnchor(p, TSLA, TSLA.defaultFactor).sell, roundPrice(p * 1.0075 ** 1.1, 2));
    const s = createInitialState({ market: TSLA, startingEquity: 500 });
    s.lastFillPrice = 350;
    s.lastFillAt = 1;
    s.highestLvl = 350;
    s.position = { size: 5, entry: 340 };
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 350.4,
      live: liveAccount({
        equity: 500,
        position: { size: 5, entry: 340 },
        positionNotional: 1752,
        orders: [],
      }),
    });
    assert.ok(buyUsedUsd(s) >= buyCapUsd(s), "over its own sleeve");
    assert.ok(underTotalCap(s, 25));
    assert.ok(s.actions.some((a) => a.type === "place" && a.side === "buy"), "the sleeve does not block the buy");
    assert.ok(s.actions.some((a) => a.type === "place" && a.side === "sell" && a.reduceOnly));
  });

  it("ETH uses 0.80% / 50x accumulate, $25 ticket, 1.1-step TP", () => {
    assert.equal(ETH.marketId, 0);
    assert.equal(ETH.maxLeverage, 50);
    assert.equal(ETH.orderNotional, 25);
    assert.equal(ETH.defaultFactor, 1.008);
    assert.equal(ETH.impulseTriggerPct, 1.25);
    assert.equal(ETH.impulseCoolPct, 0.56);
    assert.equal(ETH.buyCapEquityMult, 4.5);
    assert.equal(ETH.proximityMinPct, 1);
    assert.equal(ETH.proximityMult, 1.25);
    const p = 2483.42;
    const lv = levelsFromAnchor(p, ETH, ETH.defaultFactor);
    assert.equal(lv.buy, roundPrice(p / 1.008, 2));
    assert.equal(lv.sell, roundPrice(p * 1.008 ** 1.1, 2));
    const s = createInitialState({ market: ETH, startingEquity: 500 });
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: p,
      live: liveAccount({
        equity: 500,
        position: { size: 0, entry: 0 },
        orders: [],
      }),
    });
    const buy = downLevel(s.lastFillPrice ?? p, ETH.defaultFactor, ETH.priceDecimals);
    assert.ok(s.actions.some((a) => a.type === "place" && a.side === "buy" && Math.abs(a.price - buy) < 1e-6));
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "sell"));
  });

  it("GEV uses 0.80% / 10x accumulate, $25 ticket, 1-decimal price", () => {
    assert.equal(GEV.marketId, 218);
    assert.equal(GEV.maxLeverage, 10);
    assert.equal(GEV.orderNotional, 25);
    assert.equal(GEV.defaultFactor, 1.008);
    assert.equal(GEV.impulseCoolPct, 0.56);
    assert.equal(GEV.priceDecimals, 1);
    assert.equal(GEV.proximityMinPct, 1);
    const p = 953.8;
    const lv = levelsFromAnchor(p, GEV, GEV.defaultFactor);
    assert.equal(lv.buy, roundPrice(p / 1.008, 1));
    assert.equal(lv.sell, roundPrice(p * 1.008 ** 1.1, 1));
    const s = createInitialState({ market: GEV, startingEquity: 500 });
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: p,
      live: liveAccount({
        equity: 500,
        position: { size: 0, entry: 0 },
        orders: [],
      }),
    });
    const buy = downLevel(s.lastFillPrice ?? p, GEV.defaultFactor, GEV.priceDecimals);
    assert.ok(s.actions.some((a) => a.type === "place" && a.side === "buy" && Math.abs(a.price - buy) < 1e-6));
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "sell"));
  });

  it("XAU uses 0.50% / 25x accumulate, $25 ticket, impulse 0.65/0.35", () => {
    assert.equal(XAU.marketId, 92);
    assert.equal(XAU.maxLeverage, 25);
    assert.equal(XAU.orderNotional, 25);
    assert.equal(XAU.defaultFactor, 1.005);
    assert.equal(XAU.impulseTriggerPct, 0.65);
    assert.equal(XAU.impulseCoolPct, 0.35);
    assert.equal(XAU.buyCapEquityMult, 4.5);
    const p = 4424.04;
    const lv = levelsFromAnchor(p, XAU, XAU.defaultFactor);
    assert.equal(lv.buy, roundPrice(p / 1.005, 2));
    assert.equal(lv.sell, roundPrice(p * 1.005 ** 1.1, 2));
    const s = createInitialState({ market: XAU, startingEquity: 500 });
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: p,
      live: liveAccount({
        equity: 500,
        position: { size: 0, entry: 0 },
        orders: [],
      }),
    });
    const buy = downLevel(s.lastFillPrice ?? p, XAU.defaultFactor, XAU.priceDecimals);
    assert.ok(s.actions.some((a) => a.type === "place" && a.side === "buy" && Math.abs(a.price - buy) < 1e-6));
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "sell"));
  });

  it("BTC uses 0.60% / 50x accumulate, $25 ticket, impulse 1.00/0.42", () => {
    assert.equal(BTC.marketId, 1);
    assert.equal(BTC.maxLeverage, 50);
    assert.equal(BTC.orderNotional, 25);
    assert.equal(BTC.defaultFactor, 1.006);
    assert.equal(BTC.impulseTriggerPct, 1);
    assert.equal(BTC.impulseCoolPct, 0.42);
    assert.equal(BTC.priceDecimals, 1);
    const p = 78778.7;
    const lv = levelsFromAnchor(p, BTC, BTC.defaultFactor);
    assert.equal(lv.buy, roundPrice(p / 1.006, 1));
    assert.equal(lv.sell, roundPrice(p * 1.006 ** 1.1, 1));
    const s = createInitialState({ market: BTC, startingEquity: 500 });
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: p,
      live: liveAccount({
        equity: 500,
        position: { size: 0, entry: 0 },
        orders: [],
      }),
    });
    const buy = downLevel(s.lastFillPrice ?? p, BTC.defaultFactor, BTC.priceDecimals);
    assert.ok(s.actions.some((a) => a.type === "place" && a.side === "buy" && Math.abs(a.price - buy) < 1e-6));
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "sell"));
  });

  it("first run with no lastFill seeds from mark and places −1 buy", () => {
    const s = createInitialState({ market: TSLA, startingEquity: 500 });
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 350.42,
      live: liveAccount({
        equity: 500,
        position: { size: 0, entry: 0 },
        orders: [],
      }),
    });
    assert.ok(s.lastFillPrice && Math.abs(s.lastFillPrice - 350.42) < 0.02);
    const buy = downLevel(s.lastFillPrice, TSLA.defaultFactor, TSLA.priceDecimals);
    assert.ok(s.actions.some((a) => a.type === "place" && a.side === "buy" && Math.abs(a.price - buy) < 1e-6));
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "sell"));
  });

  it("manual leftover at mark does not block the first −1 buy", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 500 });
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 140.75,
      live: liveAccount({
        equity: 500,
        position: { size: 0, entry: 0 },
        orders: [
          { id: "manual", side: "buy", price: 140.73, qty: 0.18, notional: 25, placedAt: 1, mine: false },
        ],
      }),
    });
    const buy = downLevel(s.lastFillPrice ?? 140.75, SPCX.defaultFactor, SPCX.priceDecimals);
    assert.ok(s.actions.some((a) => a.type === "place" && a.side === "buy" && Math.abs(a.price - buy) < 1e-6));
    assert.ok(!s.actions.some((a) => a.type === "cancel" && a.orderId === "manual"));
  });

  it("skips reduce-only sell when position is below Lighter min size", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 500 });
    s.lastFillPrice = 140.75;
    s.lastFillAt = 1;
    s.highestLvl = 140.75;
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 140.75,
      live: liveAccount({
        equity: 510,
        position: { size: 0.0156, entry: 140.7 },
        positionNotional: 2.2,
        orders: [],
      }),
    });
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "sell"));
    const buy = downLevel(140.75, SPCX.defaultFactor, SPCX.priceDecimals);
    assert.ok(s.actions.some((a) => a.type === "place" && a.side === "buy" && Math.abs(a.price - buy) < 1e-6));
  });

  it("TP sell is 1.1 entry steps above lastFill", () => {
    const last = 140;
    const lv = levelsFromAnchor(last, SPCX, SPCX.defaultFactor);
    assert.equal(lv.sell, roundPrice(last * SPCX.defaultFactor ** 1.1, 2));
    assert.equal(lv.buy, roundPrice(last / SPCX.defaultFactor, 2));
    const s = createInitialState({ market: SPCX, startingEquity: 5000 });
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.highestLvl = last;
    s.position = { size: 5, entry: 138 };
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 140.2,
      live: liveAccount({
        equity: 2000,
        position: { size: 5, entry: 138 },
        positionNotional: 700,
        orders: [],
      }),
    });
    const sell = s.actions.find((a) => a.type === "place" && a.side === "sell");
    assert.ok(sell);
    assert.equal(sell.price, lv.sell);
  });

  it("under the cap, an underwater long does not sell a full $25 level", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 10_000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.highestLvl = 150;
    s.position = { size: 2, entry: 150 };
    setArmed(s, true);
    step(s, { now: 2_000, mark: 140 });
    assert.ok(buyUsedUsd(s) < buyCapUsd(s));
    assert.equal(s.plusPack?.tickets, 3, "no buy under the sell three up, so the pack buys");
    assert.ok(s.orders.some((o) => o.side === "buy"));
    assert.ok(!s.orders.some((o) => o.side === "sell"));
  });

  it("a book past its sleeve cap buys 3 tickets when the total is not full", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 10_000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.highestLvl = 200;
    s.position = { size: 60, entry: 200 };
    setArmed(s, true);
    step(s, { now: 2_000, mark: 140 });
    assert.ok(buyUsedUsd(s) > buyCapUsd(s));
    assert.equal(s.plusPack?.tickets, 3);
    const buy = s.orders.find((o) => o.side === "buy");
    assert.ok(buy, "the sleeve cap does not block the 3 tickets");
    assert.ok(Math.abs(buy!.notional - 75) < 2, `3 × $25 at the market, got ${buy?.notional}`);
    assert.equal(s.orders.filter((o) => o.side === "buy").length, 1, "only the ticket buy, no extra bid");
    assert.ok(!s.orders.some((o) => o.side === "sell"), "no sell until the buy fills");
    s.orders.push({
      id: "extra-1",
      side: "sell",
      price: 150,
      qty: 0.2,
      notional: 30,
      placedAt: 1,
      mine: true,
    });
    s.orders.push({
      id: "extra-2",
      side: "buy",
      price: 130,
      qty: 0.2,
      notional: 26,
      placedAt: 1,
      mine: true,
    });
    step(s, { now: 3_000, mark: 140 });
    assert.ok(!s.orders.some((o) => o.id === "extra-1" || o.id === "extra-2"), "the two extras are cancelled");
    assert.equal(s.orders.filter((o) => o.side === "buy").length, 1);
    s.lastFillSide = "buy";
    s.lastFillPrice = s.plusPack!.buyPrice;
    s.lastFillAt = s.now;
    s.orders = s.orders.filter((o) => o.side !== "buy");
    step(s, { now: 4_000, mark: 140 });
    const sells = s.orders.filter((o) => o.side === "sell");
    assert.equal(sells.length, 1, "one sell after the buy, not all three");
    assert.ok(sells[0]!.price > s.plusPack!.buyPrice);
  });

  it("ANT tickets use ANT's own level, then cancel extras", () => {
    const s = createInitialState({ market: ANT, startingEquity: 10_000 });
    s.lastFillPrice = 120;
    s.lastFillAt = 1;
    s.lastFillSide = "sell";
    s.position = { size: 20, entry: 150 };
    setArmed(s, true);
    step(s, { now: 2_000, mark: 120 });
    assert.equal(s.plusPack?.tickets, 3);
    assert.equal(s.orders.filter((o) => o.side === "buy").length, 1);
    const bunch = {
      id: "ant-bunch",
      side: "buy" as const,
      price: 110,
      qty: 0.2,
      notional: 22,
      placedAt: 1,
      mine: true,
      holdUntilFill: true,
    };
    s.orders.push(bunch);
    s.orders.push({
      id: "ant-extra",
      side: "sell",
      price: 130,
      qty: 0.2,
      notional: 26,
      placedAt: 1,
      mine: true,
    });
    step(s, { now: 3_000, mark: 120 });
    assert.ok(s.orders.some((o) => o.id === "ant-bunch"), "the bunch stays");
    assert.ok(!s.orders.some((o) => o.id === "ant-extra"), "a plain extra is cancelled");
    assert.ok(s.orders.some((o) => o.side === "buy" && !o.holdUntilFill), "the ticket buy stays");
    s.lastFillSide = "buy";
    s.lastFillPrice = s.plusPack!.buyPrice;
    s.lastFillAt = s.now;
    s.plusPack!.filled = 0;
    s.orders = s.orders.filter((o) => o.side !== "buy");
    step(s, { now: 4_000, mark: 120 });
    const sell = s.orders.find((o) => o.side === "sell");
    assert.ok(sell);
    const up = upLevel(s.plusPack!.buyPrice, ANT.defaultFactor, ANT.priceDecimals);
    assert.ok(Math.abs(sell!.price - up) < 0.02, "the sell is one ANT level above the buy");
    assert.equal(s.orders.filter((o) => o.side === "sell").length, 1);
  });

  it("a capped book still buys the 3 tickets during an impulse when the total is not full", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 10_000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.position = { size: 50, entry: 200 };
    setArmed(s, true);
    step(s, { now: 2_000, mark: 138.5 });
    assert.equal(s.impulse, "sell");
    assert.equal(s.plusPack?.tickets, 3, "sleeve full and no buy under the +3 sell, so the 3-lvl buy is the missing one");
    assert.ok(s.orders.some((o) => o.side === "buy"), "the pack is the missing buy");
  });

  it("a long already in plus keeps the small sell and does not buy 3 at the market", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 10_000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 2, entry: 130 };
    setArmed(s, true);
    step(s, { now: 2_000, mark: 140 });
    assert.equal(s.plusPack, null);
    const sell = s.orders.find((o) => o.side === "sell");
    assert.ok(sell);
    assert.ok(Math.abs(sell.notional - 13) < 2, `harvest floor $13, got ${sell?.notional}`);
    assert.ok(!s.orders.some((o) => o.side === "buy" && Math.abs(o.price - 140) < 0.02));
  });

  it("under the cap, a long in profit sells the small clip, not 3 tickets", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 10_000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.highestLvl = 140;
    s.position = { size: 2, entry: 130 };
    setArmed(s, true);
    step(s, { now: 2_000, mark: 140 });
    assert.equal(s.plusPack, null);
    const sell = s.orders.find((o) => o.side === "sell");
    assert.ok(sell);
    assert.ok(Math.abs(sell.notional - 13) < 2, `harvest floor $13, got ${sell?.notional}`);
    assert.ok(!s.orders.some((o) => Math.abs(o.notional - 75) < 2));
  });
});

describe("portfolio sleeves", () => {
  it("weights sum to 90% of full equity; cap is sleeve × 4.5", () => {
    const sum = Object.values(MARKETS)
      .filter((m) => m.weight)
      .reduce((a, m) => a + (m.weight ?? 0), 0);
    assert.ok(Math.abs(sum - 0.9) < 1e-9);
    assert.equal(SPCX.weight, 0.185);
    assert.equal(SPCX.bandLow, 0.18);
    assert.equal(SPCX.bandHigh, 0.28);
    assert.equal(ANT.weight, 0.055);
    assert.equal(NATGAS.weight, 0.075);
    assert.equal(GEV.weight, 0.17);
    assert.equal(XAU.weight, 0.15);
    assert.equal(TSLA.weight, 0.11);
    assert.equal(BTC.weight, 0.095);
    assert.equal(ETH.weight, 0.06);
    const s = createInitialState({ market: SPCX, startingEquity: 10_000 });
    s.accountSource = "sim";
    s.accountEquity = 10_000;
    s.mark = 150;
    assert.equal(Math.round(sleeveUsd(s)), 1850);
    assert.equal(Math.round(buyCapUsd(s)), 8325);
  });

  it("ANT does not sell when no buy is under the sell", () => {
    const s = createInitialState({ market: ANT, startingEquity: 10_000 });
    s.lastFillPrice = 120;
    s.lastFillAt = 1;
    s.lastFillSide = "sell";
    s.highestLvl = 140;
    s.position = { size: 2, entry: 150 };
    setArmed(s, true);
    step(s, { now: 5_000, mark: 120 });
    assert.ok(buyUsedUsd(s) < buyCapUsd(s));
    assert.ok(!s.orders.some((o) => o.side === "sell"), "no buy under this sell");
    assert.equal(s.plusPack?.tickets, 3, "no buy under the sell three up, so the pack buys");
    assert.ok(s.orders.some((o) => o.side === "buy"));
  });

  it("no 3-ticket buy while the up leg is still at the high", () => {
    const s = createInitialState({ market: TSLA, startingEquity: 10_000 });
    s.lastFillPrice = 390;
    s.lastFillAt = 1;
    s.lastFillSide = "buy";
    s.position = { size: 2, entry: 360 };
    s.campaignSide = "buy";
    s.campaignExtreme = 392;
    setArmed(s, true);
    step(s, { now: 5_000, mark: 392 });
    assert.equal(s.plusPack, null, "do not buy 3 at the top of the leg");
    assert.ok(!s.orders.some((o) => o.side === "buy" && (o.notional ?? 0) > 40));
  });

  it("does not step a new sell when the last-fill +1 is under the mark", () => {
    const s = createInitialState({ market: TSLA, startingEquity: 10_000 });
    s.lastFillPrice = 360.23;
    s.lastFillAt = 1;
    s.lastFillSide = "buy";
    s.impulseAnchor = 368.51;
    s.position = { size: 2.95, entry: 350 };
    setArmed(s, true);
    const levels = levelsFromAnchor(360.23, TSLA, TSLA.defaultFactor);
    step(s, { now: 5_000, mark: 368.51 });
    assert.equal(s.impulse, "none");
    assert.ok(!s.orders.some((o) => o.side === "sell"), "the last-fill +1 is under the mark — not a new level");
    const buy = s.orders.find((o) => o.side === "buy" && !o.holdUntilFill);
    assert.ok(buy && Math.abs(buy.price - levels.buy) < 0.05, `buy stays the last fill −1 ${levels.buy}, got ${buy?.price}`);
    step(s, { now: 8_000, mark: 368.51 });
    assert.equal(s.orders.filter((o) => o.side === "buy" && !o.holdUntilFill).length, 1);
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "sell"));
  });

  it("a sold +1 is the one sell and is not stepped an extra level", () => {
    const s = createInitialState({ market: ANT, startingEquity: 10_000 });
    const anchor = 156.76;
    s.lastFillPrice = anchor;
    s.lastFillAt = 1;
    s.lastFillSide = "buy";
    s.impulseAnchor = anchor;
    s.position = { size: 4, entry: 140 };
    setArmed(s, true);
    const live = (mark: number, orders: typeof s.orders = []) =>
      liveAccount({
        equity: 10_000,
        position: { size: 4, entry: 140 },
        positionNotional: 4 * mark,
        orders,
      });
    step(s, { now: 5_000, mark: 156.48, live: live(156.48) });
    const sell = s.orders.find((o) => o.side === "sell" && !o.holdUntilFill);
    const target = validLevels(s).sell;
    assert.ok(sell, "the +1 sell is placed");
    assert.ok(Math.abs(sell.price - target) < 0.05, `one target ${target}, got ${sell.price}`);
    assert.ok(sell.price < upLevel(target, ANT.defaultFactor, ANT.priceDecimals) - 0.2, "not stepped an extra level");
    const px = sell.price;
    step(s, { now: 20_000, mark: 156.26, live: live(156.26, s.orders) });
    assert.ok(
      s.orders.some((o) => o.side === "sell" && Math.abs(o.price - px) < 0.05),
      "the same sell stays when the mark moves inside the level",
    );
    assert.ok(!s.logs.some((l) => l.message.includes("not in allowed set")));
  });

  it("an ANT order that stays on the book is not canceled again every pass", () => {
    const s = createInitialState({ market: ANT, startingEquity: 10_000 });
    s.lastFillPrice = 137;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.impulseAnchor = 137.2;
    s.position = { size: 3.9, entry: 130 };
    setArmed(s, true);
    const extra = { id: "9001", side: "buy" as const, price: 132.25, qty: 0.18, notional: 24, placedAt: 1, mine: true };
    const live = (orders: typeof s.orders) =>
      liveAccount({
        equity: 3649,
        position: { size: 3.9, entry: 130 },
        positionNotional: 3.9 * 137.2,
        orders,
      });
    step(s, { now: 10_000, mark: 137.2, live: live([extra]) });
    const cleans = () => s.logs.filter((l) => l.message.includes("132.25") && l.message.includes("not in allowed set")).length;
    assert.equal(cleans(), 1);
    step(s, { now: 20_000, mark: 137.2, live: live([extra]) });
    assert.equal(cleans(), 1, "still on the book, but not a new clean");
    assert.ok(!s.orders.some((o) => o.id === "9001"));
    step(s, { now: 80_000, mark: 137.2, live: live([extra]) });
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "9001" && a.why === "still on book"));
  });

  it("a filled sell with no buy under it places the next buy and no sell", () => {
    const s = createInitialState({ market: TSLA, startingEquity: 10_000 });
    s.lastFillPrice = 368.66;
    s.lastFillSide = "sell";
    s.lastFillAt = 1;
    s.impulseAnchor = 368.66;
    s.position = { size: 2, entry: 400 };
    setArmed(s, true);
    step(s, { now: 5_000, mark: 368.66 });
    assert.equal(s.plusPack?.tickets, 3, "no buy under the sell three up, so the pack buys");
    assert.ok(s.orders.some((o) => o.side === "buy"), "the ticket buy is placed");
    assert.ok(!s.orders.some((o) => o.side === "sell"), "no sell above a fill that has no buy under it");
  });

  it("an older real buy still under the price lets TSLA sell after a later sell fill", () => {
    const s = createInitialState({ market: TSLA, startingEquity: 10_000 });
    s.lastFillPrice = 368.66;
    s.lastFillSide = "sell";
    s.lastFillAt = 2;
    s.impulseAnchor = 368.66;
    s.position = { size: 2, entry: 400 };
    s.buyLots = [{ price: 360, qty: 1 }];
    setArmed(s, true);
    step(s, { now: 5_000, mark: 368.66 });
    assert.equal(s.plusPack, null, "the 360 buy is enough, no 3 tickets");
    assert.ok(s.orders.some((o) => o.side === "sell"), "the real buy under counts");
  });

  it("an unfilled 3-ticket buy moves to the new mark after 30 minutes down", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 10_000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.lastFillSide = "sell";
    s.impulseAnchor = 140;
    s.position = { size: 40, entry: 200 };
    setArmed(s, true);
    step(s, { now: 2_000, mark: 140 });
    const first = s.orders.find((o) => o.side === "buy");
    assert.ok(first && Math.abs(first.price - 140) < 0.05);
    step(s, { now: 2_000 + 31 * 60_000, mark: 130 });
    const buy = s.orders.find((o) => o.side === "buy" && !o.holdUntilFill);
    assert.ok(buy && Math.abs(buy.price - 130) < 0.05, `buy should follow the mark, got ${buy?.price}`);
    assert.ok(s.logs.some((l) => l.message.includes("unfilled 30m")));
  });

  it("after the first ticket sell, ±1 runs until the other levels are gone", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 10_000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.lastFillSide = "sell";
    s.impulseAnchor = 140;
    s.position = { size: 40, entry: 200 };
    setArmed(s, true);
    step(s, { now: 2_000, mark: 140 });
    assert.equal(s.plusPack?.tickets, 3);
    s.plusPack!.bought = true;
    s.plusPack!.filled = 3;
    s.plusPack!.sold = 1;
    s.lastFillSide = "sell";
    s.lastFillPrice = s.plusPack!.sellPrices[0]!;
    s.lastFillAt = s.now;
    s.orders = s.orders.filter((o) => o.side !== "buy");
    step(s, { now: 4_000, mark: 140 });
    assert.ok(s.plusPack && s.plusPack.sold < s.plusPack.tickets, "the other ticket levels are still open");
    assert.ok(s.orders.some((o) => o.side === "sell"), "a sell is working");
  });

  it("when one ±1 fills, the other is canceled and the new ±1 is placed", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 10_000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.lastFillSide = "buy";
    s.impulseAnchor = 140;
    s.position = { size: 1, entry: 130 };
    s.orders = [
      { id: "pair-buy", side: "buy", price: 139.3, qty: 0.18, notional: 25, placedAt: 1, mine: true },
      { id: "pair-sell", side: "sell", price: 140.7, qty: 0.18, notional: 25, placedAt: 1, mine: true },
      { id: "bunch", side: "buy", price: 138, qty: 0.2, notional: 28, placedAt: 1, mine: true, holdUntilFill: true },
    ];
    setArmed(s, true);
    step(s, { now: 2_000, mark: 140 });
    step(s, { now: 3_000, mark: 139.3 });
    assert.ok(!s.orders.some((o) => o.id === "pair-sell"), "the unfilled ±1 is canceled");
    assert.ok(s.orders.some((o) => o.id === "bunch"), "a bunch is not the leftover");
    assert.ok(s.orders.some((o) => o.side === "sell" && !o.holdUntilFill), "a new sell is placed");
    assert.ok(s.orders.some((o) => o.side === "buy" && !o.holdUntilFill), "±1 buy ignores the bunch");
  });

  it("ANT closes the other half after a full fill, even if the position lags one poll", () => {
    const s = createInitialState({ market: ANT, startingEquity: 10_000 });
    const anchor = 137;
    const lv = levelsFromAnchor(anchor, ANT, ANT.defaultFactor);
    s.lastFillPrice = anchor;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.position = { size: 1, entry: 130 };
    const buy = { id: "ant-buy", side: "buy" as const, price: lv.buy, qty: 0.2, notional: 25, placedAt: 1, mine: true };
    const sell = { id: "ant-sell", side: "sell" as const, price: lv.sell, qty: 0.18, notional: 25, placedAt: 1, mine: true };
    setArmed(s, true);
    const book = (orders: GridOrder[], size: number) =>
      liveAccount({
        equity: 10_000,
        position: { size, entry: 130 },
        positionNotional: size * anchor,
        orders,
      });
    step(s, { now: 2_000, mark: anchor, live: book([buy, sell], 1) });
    step(s, { now: 3_000, mark: anchor, live: book([sell], 1) });
    assert.equal(s.lastFillPrice, anchor, "position has not moved, so it is not a fill yet");
    step(s, { now: 4_000, mark: anchor, live: book([sell], 1.2) });
    assert.ok(Math.abs((s.lastFillPrice ?? 0) - lv.buy) < 0.02, "the full position move is the fill");
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "ant-sell"), "the old half is canceled");
    assert.ok(
      !s.actions.some((a) => a.type === "place" && a.side === "sell"),
      "a new sell is rejected while the old half is still within distance",
    );
    step(s, { now: 6_000, mark: anchor, live: book([], 1.2) });
    assert.ok(s.actions.some((a) => a.type === "place" && a.side === "sell"), "the half is missing, so the new sell is placed");
  });

  it("a leftover order is cancelled and the live ±1 is placed", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 10_000 });
    s.lastFillPrice = 140;
    s.lastFillAt = 1;
    s.lastFillSide = "buy";
    s.impulseAnchor = 140;
    s.position = { size: 1, entry: 130 };
    s.orders = [{ id: "old", side: "sell", price: 200, qty: 0.1, notional: 20, placedAt: 1, mine: true }];
    setArmed(s, true);
    step(s, { now: 5_000, mark: 140 });
    assert.ok(!s.orders.some((o) => o.id === "old"));
    assert.ok(s.orders.some((o) => o.side === "sell" && o.price < 150));
  });

  it("every asset uses the same ticket rule on its own spacing", () => {
    const px: Record<string, number> = {
      NATGAS: 3,
      SPCX: 140,
      TSLA: 400,
      ETH: 3000,
      GEV: 600,
      XAU: 2600,
      BTC: 90_000,
      ANT: 120,
    };
    for (const m of Object.values(MARKETS)) {
      if (m.strategy !== "accumulate") continue;
      const mark = px[m.symbol]!;
      const s = createInitialState({ market: m, startingEquity: 100_000 });
      s.lastFillPrice = mark;
      s.lastFillAt = 1;
      s.lastFillSide = "sell";
      s.position = { size: (buyCapUsd(s) / mark) * 1.2, entry: mark * 1.2 };
      setArmed(s, true);
      step(s, { now: 2_000, mark });
      assert.equal(s.spacingPct, m.defaultSpacingPct, m.symbol);
      assert.equal(s.plusPack?.tickets, 3, m.symbol);
      s.lastFillSide = "buy";
      s.lastFillPrice = s.plusPack!.buyPrice;
      s.lastFillAt = s.now;
      s.plusPack!.filled = 0;
      s.orders = s.orders.filter((o) => o.side !== "buy");
      step(s, { now: 4_000, mark });
      const sell = s.orders.find((o) => o.side === "sell");
      assert.ok(sell, m.symbol);
      const up = upLevel(s.plusPack!.buyPrice, m.defaultFactor, m.priceDecimals);
      assert.ok(Math.abs(sell!.price - up) <= 10 ** -m.priceDecimals, `${m.symbol} sell ${sell!.price} wanted ${up}`);
    }
  });

  it("ANT uses 0.75% / 10x, impulse 1.05/0.30, same 1.25 proximity", () => {
    assert.equal(ANT.marketId, 10902);
    assert.equal(ANT.maxLeverage, 10);
    assert.equal(ANT.orderNotional, 25);
    assert.equal(ANT.defaultSpacingPct, 0.75);
    assert.equal(ANT.impulseTriggerPct, 1.05);
    assert.equal(ANT.impulseCoolPct, 0.3);
    assert.equal(ANT.proximityMinPct, 0.9375);
    assert.equal(ANT.minBaseAmount, 0.1);
    assert.equal(ANT.bandLow, 0.05);
    const p = 118.4;
    const lv = levelsFromAnchor(p, ANT, ANT.defaultFactor);
    assert.equal(lv.buy, roundPrice(p / 1.0075, 2));
    assert.equal(lv.sell, roundPrice(p * 1.0075 ** 1.1, 2));
  });

  it("underweight snaps highest_lvl to mark and sells 25%", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 10_000 });
    s.lastFillPrice = 150;
    s.lastFillAt = 1;
    s.highestLvl = 160;
    s.position = { size: 10, entry: 148 };
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 149,
      live: liveAccount({
        equity: 10_000,
        position: { size: 10, entry: 148 },
        positionNotional: 1490,
        orders: [],
      }),
    });
    assert.ok(isUnderweight(s));
    assert.ok(positionWeight(s) <= 0.18);
    assert.equal(s.highestLvl, 149);
    const sell = s.actions.find((a) => a.type === "place" && a.side === "sell");
    assert.ok(sell);
    const usd = sell.qty * sell.price;
    assert.ok(usd >= 13 - 0.5);
    assert.ok(usd < 16);
  });

  it("in-band sell below ATH is 90%; band_high does not block buys", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 10_000 });
    s.lastFillPrice = 148;
    s.lastFillAt = 1;
    s.highestLvl = 160;
    s.position = { size: 20, entry: 145 };
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 148.2,
      live: liveAccount({
        equity: 10_000,
        position: { size: 20, entry: 145 },
        positionNotional: 2964,
        orders: [],
      }),
    });
    assert.ok(!isUnderweight(s));
    assert.ok(positionWeight(s) > 0.28);
    assert.equal(s.highestLvl, 160);
    const sell = s.actions.find((a) => a.type === "place" && a.side === "sell");
    assert.ok(sell);
    const expectUsd = 25 * 0.9;
    assert.ok(Math.abs(sell.qty * sell.price - expectUsd) / expectUsd < 0.35);
    assert.ok(s.actions.some((a) => a.type === "place" && a.side === "buy"));
  });

  it("does not halt buys on remaining cash when sleeve cap has room", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 10_000 });
    s.lastFillPrice = 150;
    s.lastFillAt = 1;
    s.highestLvl = 150;
    s.position = { size: 2, entry: 149 };
    setArmed(s, true);
    step(s, {
      now: 2_000,
      mark: 150,
      live: liveAccount({
        equity: 10_000,
        position: { size: 2, entry: 149 },
        positionNotional: 300,
        foreignMargin: 9_990,
        orders: [],
      }),
    });
    assert.ok(remainingCapacity(s) < 25);
    assert.ok(buyUsedUsd(s) < buyCapUsd(s));
    const buy = downLevel(150, SPCX.defaultFactor, SPCX.priceDecimals);
    assert.ok(s.actions.some((a) => a.type === "place" && a.side === "buy" && Math.abs(a.price - buy) < 1e-6));
  });
});

describe("proximity leftovers", () => {
  function ord(
    id: string,
    side: "buy" | "sell",
    price: number,
    qty: number,
    extra: Partial<GridOrder> = {},
  ): GridOrder {
    return {
      id,
      side,
      price,
      qty,
      notional: qty * price,
      placedAt: 1,
      mine: true,
      holdUntilFill: true,
      ...extra,
    };
  }

  it("ANT cancels the non-hold ladder, keeps a resting bunch, and leaves the manual", () => {
    const s = createInitialState({ market: ANT, startingEquity: 10_000 });
    const last = 121.26;
    const lv = levelsFromAnchor(last, ANT, ANT.defaultFactor);
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.highestLvl = 123;
    s.position = { size: 5, entry: 119 };
    setArmed(s, true);
    const dupHi = roundPrice(lv.buy * 1.0008, ANT.priceDecimals);
    const dupLo = roundPrice(lv.buy * 0.9992, ANT.priceDecimals);
    const far = roundPrice(lv.buy * 0.97, ANT.priceDecimals);
    const sellDup = roundPrice(lv.sell * 1.001, ANT.priceDecimals);
    const orders = [
      ord("bid-lvl", "buy", lv.buy, 0.21, { holdUntilFill: false }),
      ord("bid-dup-a", "buy", dupHi, 0.21, { holdUntilFill: false }),
      ord("bid-dup-b", "buy", dupLo, 0.21, { holdUntilFill: false }),
      ord("bid-hold", "buy", last, 0.42, { holdUntilFill: true }),
      ord("bid-far", "buy", far, 0.21, { holdUntilFill: false }),
      ord("manual", "buy", 110, 2, { mine: false, holdUntilFill: false, notional: 220 }),
      ord("ask-lvl", "sell", lv.sell, 0.11, { holdUntilFill: false }),
      ord("ask-dup", "sell", sellDup, 0.1061, { holdUntilFill: false }),
    ];
    step(s, {
      now: 2_000,
      mark: last,
      live: liveAccount({
        equity: 10_000,
        position: { size: 5, entry: 119 },
        positionNotional: 5 * last,
        orders,
      }),
    });
    assert.ok(s.orders.some((o) => o.id === "bid-hold"), "a resting bunch stays until it fills");
    assert.ok(!s.actions.some((a) => a.type === "cancel" && a.orderId === "bid-hold"));
    assert.ok(s.orders.some((o) => o.id === "bid-lvl"), "the ±1 stays; a bunch is a different group");
    assert.ok(!s.orders.some((o) => o.id === "bid-far"), "a far ladder rung is still not the ±1");
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "bid-far"));
    assert.ok(s.orders.some((o) => o.id === "manual"));
    assert.ok(s.orders.some((o) => o.id === "ask-lvl"));
    assert.ok(!s.orders.some((o) => o.id === "bid-dup-a" || o.id === "bid-dup-b" || o.id === "ask-dup"));
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "bid-dup-a"));
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "ask-dup"));
    assert.ok(!s.actions.some((a) => a.type === "cancel" && a.orderId === "manual"));
  });

  it("ANT up impulse cuts a resting ladder to one per side and does not buy under it", () => {
    const s = createInitialState({ market: ANT, startingEquity: 10_000 });
    s.lastFillPrice = 122;
    s.lastFillAt = 1;
    s.position = { size: 1, entry: 120 };
    setArmed(s, true);
    const live = (mark: number, orders: GridOrder[]) =>
      liveAccount({
        equity: 10_000,
        position: { size: 1, entry: 120 },
        positionNotional: mark,
        orders,
      });
    step(s, { now: 5_000, mark: 129.71, live: live(129.71, []) });
    assert.equal(s.impulse, "buy");
    const ladder = [118.52, 119.87, 122.44, 126.37].map((price, i) =>
      ord(`b${i}`, "buy", price, 0.2, { holdUntilFill: false }),
    );
    ladder.push(
      ord("s0", "sell", 130.09, 0.1, { holdUntilFill: false }),
      ord("s1", "sell", 131.4, 0.1, { holdUntilFill: false }),
    );
    step(s, { now: 8_000, mark: 129.9, live: live(129.9, ladder) });
    assert.equal(s.impulse, "buy", "rip is still the up leg");
    const buys = s.orders.filter((o) => o.mine !== false && o.side === "buy" && !o.holdUntilFill);
    const sells = s.orders.filter((o) => o.mine !== false && o.side === "sell" && !o.holdUntilFill);
    assert.equal(buys.length, 1, `one buy stays under the up leg, got ${buys.map((o) => o.price).join(",")}`);
    assert.ok(Math.abs(buys[0]!.price - 126.37) < 0.01, "the nearer unfilled buy is the one kept");
    assert.equal(sells.length, 0, `sells come off, got ${sells.map((o) => o.price).join(",")}`);
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "buy" && a.price < 129));
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "b0"));
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "s0"));
  });

  it("ANT does not add a bid or ask next to a ladder it does not own", () => {
    const s = createInitialState({ market: ANT, startingEquity: 10_000 });
    s.lastFillPrice = 122;
    s.lastFillAt = 1;
    s.position = { size: 3.98, entry: 129.14 };
    setArmed(s, true);
    const manual = (id: string, side: "buy" | "sell", price: number, qty: number): GridOrder => ({
      id,
      side,
      price,
      qty,
      notional: qty * price,
      placedAt: 1,
      mine: false,
    });
    const orders = [
      ...[127.73, 126.39, 124.67, 123.98, 123.24, 122.44, 121.46, 119.87, 118.52].map((price, i) =>
        manual(`b${i}`, "buy", price, 0.2),
      ),
      ...[132.29, 131.66, 131.64, 131.09, 130.94].map((price, i) => manual(`s${i}`, "sell", price, 0.1)),
    ];
    step(s, { now: 5_000, mark: 129.67, live: liveAccount({
      equity: 10_000,
      position: { size: 3.98, entry: 129.14 },
      positionNotional: 3.98 * 129.67,
      orders: [],
    }) });
    step(s, { now: 8_000, mark: 129.67, live: liveAccount({
      equity: 10_000,
      position: { size: 3.98, entry: 129.14 },
      positionNotional: 3.98 * 129.67,
      orders,
    }) });
    assert.equal(s.impulse, "buy");
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "buy"), "no bid beside the existing buys");
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "sell"), "no ask beside the existing sells");
    assert.ok(!s.actions.some((a) => a.type === "cancel"), "manuals are not cancelled");
    assert.equal(s.orders.filter((o) => o.side === "buy" && o.mine === false).length, 9);
  });

  it("ANT shallow dip does not restock the bid ladder under a live up move", () => {
    const s = createInitialState({ market: ANT, startingEquity: 10_000 });
    s.lastFillPrice = 122;
    s.lastFillAt = 1;
    s.position = { size: 3.97, entry: 126 };
    setArmed(s, true);
    const live = (mark: number, orders: GridOrder[]) =>
      liveAccount({
        equity: 10_000,
        position: { size: 3.97, entry: 126 },
        positionNotional: 3.97 * mark,
        orders,
      });
    const bids = [118.52, 119.87, 121.46, 122.44, 123.24, 123.98, 124.67, 126.39, 127.73];
    const ladder = bids.map((price, i) => ord(`b${i}`, "buy", price, 0.2, { holdUntilFill: false }));
    ladder.push(
      ord("s0", "sell", 130.94, 0.34, { holdUntilFill: false }),
      ord("s1", "sell", 131.94, 0.1, { holdUntilFill: false }),
      ord("s2", "sell", 132.29, 0.1, { holdUntilFill: false }),
    );
    step(s, { now: 5_000, mark: 129.67, live: live(129.67, []) });
    assert.equal(s.impulse, "buy");
    step(s, { now: 8_000, mark: 129.67, live: live(129.67, ladder) });
    const buys = s.orders.filter((o) => o.mine !== false && o.side === "buy" && !o.holdUntilFill);
    const sells = s.orders.filter((o) => o.mine !== false && o.side === "sell" && !o.holdUntilFill);
    assert.equal(buys.length, 1, `one buy stays, got ${buys.map((o) => o.price).join(",")}`);
    assert.ok(Math.abs(buys[0]!.price - 127.73) < 0.01);
    assert.equal(sells.length, 0);
    assert.ok(!s.actions.some((a) => a.type === "place" && a.side === "buy" && a.price < 127));
    const dip = roundPrice(129.67 * (1 - 0.003), ANT.priceDecimals);
    const resting = s.orders.filter((o) => !o.id.startsWith("pending:"));
    step(s, { now: 12_000, mark: dip, live: live(dip, resting) });
    const buysAfter = s.orders.filter((o) => o.mine !== false && o.side === "buy");
    assert.ok(buysAfter.length <= 1, `after dip buys ${buysAfter.map((o) => o.price).join(",")}`);
    assert.ok(
      !s.actions.some((a) => a.type === "place" && a.side === "buy" && a.price < dip),
      "shallow dip must not place a buy under the market",
    );
  });

  it("ANT 0.40% dip does not cool; 30m inside one level places one sell and does not restack", () => {
    const s = createInitialState({ market: ANT, startingEquity: 10_000 });
    const anchor = 100;
    s.lastFillPrice = anchor;
    s.lastFillAt = 1;
    s.highestLvl = anchor;
    s.position = { size: 2, entry: 99 };
    setArmed(s, true);
    const live = (mark: number) =>
      liveAccount({
        equity: 10_000,
        position: { size: 2, entry: 99 },
        positionNotional: 2 * mark,
        orders: [],
      });
    const up = roundPrice(anchor * (1 + ANT.impulseTriggerPct / 100 + 0.001), ANT.priceDecimals);
    step(s, { now: 10_000, mark: up, live: live(up) });
    assert.equal(s.impulse, "buy");
    assert.ok(!s.actions.some((a) => a.type === "place"), "the rip itself places nothing");
    const dip = roundPrice(up * (1 - 0.004), ANT.priceDecimals);
    const clock = s.stallSince;
    step(s, { now: 70_000, mark: dip, live: live(dip) });
    assert.equal(s.impulse, "buy", "0.40% is inside the rung — still the up leg");
    assert.equal(s.stallSince, clock, "a dip inside one level does not restart the stall");
    assert.ok(!s.actions.some((a) => a.type === "place"));
    assert.ok(!s.logs.some((l) => l.message.includes("impulse cool")));
    const stallAt = 10_000 + ANT.coolStallMs;
    step(s, { now: stallAt, mark: dip, live: live(dip) });
    assert.equal(s.impulse, "none");
    const shown = snapshotPublic(s);
    assert.ok(shown.stallExtreme && shown.stallExtreme > 0, "the last extreme stays on the block after the clock slows");
    assert.ok(shown.stallElapsedMs > 0);
    assert.ok(s.logs.some((l) => l.message.includes("stall inside one level (30m book")));
    assert.ok(!s.logs.some((l) => l.message.includes("impulse start after cool")));
    const sells = s.orders.filter((o) => o.mine !== false && o.side === "sell");
    assert.equal(sells.length, 2, `bunch plus ±1, got ${sells.map((o) => `${o.price}${o.holdUntilFill ? " bunch" : ""}`).join(",")}`);
    assert.ok(sells.some((o) => o.holdUntilFill && Math.abs(o.price - dip) < 0.05), "the bunch sits on the cool mark");
    assert.ok(sells.some((o) => !o.holdUntilFill), "the ±1 sell is the other group");
    const buys = s.orders.filter((o) => o.mine !== false && o.side === "buy" && !o.holdUntilFill);
    assert.equal(buys.length, 1, "cool closed the impulse, so the normal buy is under the mark");
    assert.ok(buys[0]!.price < dip, "the buy is under the mark");
    step(s, { now: stallAt + 2_000, mark: dip, live: live(dip) });
    assert.equal(s.orders.filter((o) => o.mine !== false && o.side === "sell").length, 2);
    assert.equal(s.orders.filter((o) => o.mine !== false && o.side === "buy").length, 1);
    assert.ok(!s.actions.some((a) => a.type === "place"), "the next print at the same mark does not add another order");
  });

  it("a small new extreme does not restart the stall clock", () => {
    const s = createInitialState({ market: ANT, startingEquity: 10_000 });
    s.lastFillPrice = 100;
    s.lastFillAt = 1;
    s.highestLvl = 100;
    s.position = { size: 2, entry: 99 };
    setArmed(s, true);
    const live = (mark: number) =>
      liveAccount({
        equity: 10_000,
        position: { size: 2, entry: 99 },
        positionNotional: 2 * mark,
        orders: [],
      });
    const up = roundPrice(100 * (1 + ANT.impulseTriggerPct / 100 + 0.001), ANT.priceDecimals);
    step(s, { now: 10_000, mark: up, live: live(up) });
    assert.equal(s.impulse, "buy");
    const clock = s.stallSince;
    const poke = roundPrice(up * (1 + 0.003), ANT.priceDecimals);
    step(s, { now: 40_000, mark: poke, live: live(poke) });
    assert.equal(s.impulse, "buy");
    assert.equal(s.stallSince, clock, "0.30% is inside one level, so the clock stays");
    assert.ok(!s.logs.some((l) => l.message.includes("stall clock restarted")));
    step(s, { now: 10_000 + ANT.coolStallMs, mark: poke, live: live(poke) });
    assert.equal(s.impulse, "none", "the original clock cools even after the small extreme");
    assert.ok(s.logs.some((l) => l.message.includes("stall inside one level")));
  });

  it("a new extreme one full level restarts the stall clock", () => {
    const s = createInitialState({ market: ANT, startingEquity: 10_000 });
    s.lastFillPrice = 100;
    s.lastFillAt = 1;
    s.highestLvl = 100;
    s.position = { size: 2, entry: 99 };
    setArmed(s, true);
    const live = (mark: number) =>
      liveAccount({
        equity: 10_000,
        position: { size: 2, entry: 99 },
        positionNotional: 2 * mark,
        orders: [],
      });
    const up = roundPrice(100 * (1 + ANT.impulseTriggerPct / 100 + 0.001), ANT.priceDecimals);
    step(s, { now: 10_000, mark: up, live: live(up) });
    const renewed = roundPrice(up * (1 + ANT.defaultSpacingPct / 100), ANT.priceDecimals);
    step(s, { now: 20_000, mark: renewed, live: live(renewed) });
    assert.equal(s.impulse, "buy", "one more level is still the same up leg");
    assert.equal(s.stallSince, 20_000, "the clock starts again from the new extreme");
    assert.ok(s.logs.some((l) => l.message.includes("stall clock restarted")));
    step(s, { now: 10_000 + ANT.coolStallMs, mark: renewed, live: live(renewed) });
    assert.equal(s.impulse, "buy", "the old clock does not cool");
    step(s, { now: 20_000 + ANT.coolStallMs, mark: renewed, live: live(renewed) });
    assert.equal(s.impulse, "none");
    assert.ok(s.logs.some((l) => l.message.includes("stall inside one level")));
  });

  it("ANT pullback from the high cancels the ladder and does not buy under the sell", () => {
    const s = createInitialState({ market: ANT, startingEquity: 10_000 });
    s.lastFillPrice = 122;
    s.lastFillAt = 1;
    s.highestLvl = 122;
    s.position = { size: 3.8, entry: 129.13 };
    setArmed(s, true);
    const ladder = [
      ord("s-hi", "sell", 132.18, 0.1891),
      ord("s-tp", "sell", 130.61, 0.1723),
      ord("s-lvl", "sell", 130.52, 0.19),
      ord("b-cool", "buy", 129.13, 0.19),
      ord("b-1", "buy", 128.58, 0.19),
      ord("b-mid", "buy", 127.8, 0.1942),
      ord("b-2", "buy", 127.64, 0.19),
      ord("manual", "buy", 120, 1.5, { mine: false, holdUntilFill: false, notional: 180 }),
    ];
    const live = (mark: number, orders: GridOrder[]) =>
      liveAccount({
        equity: 10_000,
        position: { size: 3.8, entry: 129.13 },
        positionNotional: 3.8 * mark,
        orders,
      });
    step(s, { now: 10_000, mark: 131.6, live: live(131.6, ladder) });
    assert.equal(s.impulse, "buy");
    assert.ok(!s.actions.some((a) => a.type === "place"), "the rip places nothing");
    step(s, { now: 20_000, mark: 129.53, live: live(129.53, ladder) });
    assert.equal(s.impulse, "sell", "past the trigger this pullback switches and places the sell now");
    const sells = s.orders.filter((o) => o.mine !== false && o.side === "sell");
    const buys = s.orders.filter((o) => o.mine !== false && o.side === "buy");
    assert.ok(sells.some((o) => o.holdUntilFill && Math.abs(o.price - 129.53) < 0.05), "switch sell at the mark");
    assert.ok(sells.some((o) => o.holdUntilFill && Math.abs(o.price - 132.18) < 0.02), "132.18 was above the high, so it comes back");
    assert.equal(sells.filter((o) => !o.holdUntilFill).length, 1, "the new down leg keeps one sell");
    assert.equal(buys.filter((o) => o.holdUntilFill).length, 4, "a sell switch does not take the buy bunches");
    assert.equal(buys.filter((o) => !o.holdUntilFill).length, 0, "the unfilled up-leg buy is removed");
    assert.ok(s.orders.some((o) => o.id === "manual"));
    assert.ok(!s.logs.some((l) => l.message.includes("impulse start after cool")));
    const resting = s.orders.filter((o) => o.mine !== false);
    step(s, { now: 22_000, mark: 129.53, live: live(129.53, resting) });
    assert.equal(s.orders.filter((o) => o.mine !== false && o.side === "sell" && o.holdUntilFill).length, 2);
    assert.equal(s.orders.filter((o) => o.mine !== false && o.side === "sell" && !o.holdUntilFill).length, 1);
    assert.equal(s.orders.filter((o) => o.mine !== false && o.side === "buy" && o.holdUntilFill).length, 4);
  });

  it("TSLA drops a stale bid line that is not the ±1 around last fill", () => {
    const s = createInitialState({ market: TSLA, startingEquity: 10_000 });
    const last = 350;
    const lv = levelsFromAnchor(last, TSLA, TSLA.defaultFactor);
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.highestLvl = last;
    s.position = { size: 2, entry: 340 };
    setArmed(s, true);
    const near = 340.9;
    const beside = 340;
    const far = 330;
    step(s, {
      now: 2_000,
      mark: last,
      live: liveAccount({
        equity: 10_000,
        position: { size: 2, entry: 340 },
        positionNotional: 700,
        orders: [
          ord("lvl", "buy", lv.buy, 0.07, { holdUntilFill: false }),
          ord("near", "buy", near, 0.07, { holdUntilFill: false }),
          ord("beside", "buy", beside, 0.07, { holdUntilFill: false }),
          ord("far", "buy", far, 0.07, { holdUntilFill: false }),
          ord("manual", "buy", 345, 1, { mine: false, holdUntilFill: false, notional: 345 }),
        ],
      }),
    });
    assert.ok(s.orders.some((o) => o.id === "lvl"));
    assert.ok(!s.orders.some((o) => o.id === "far" || o.id === "near" || o.id === "beside"), "stale line is not the ±1");
    assert.ok(s.orders.some((o) => o.id === "manual"));
    assert.ok(!s.actions.some((a) => a.type === "cancel" && a.orderId === "manual"));
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "far"));
  });

  it("keeps one sell at the ±1 and cancels the bunch, the probe, and a third sell", () => {
    const s = createInitialState({ market: SPCX, startingEquity: 8_000 });
    const last = 140;
    const lv = levelsFromAnchor(last, SPCX, SPCX.defaultFactor);
    s.lastFillPrice = last;
    s.lastFillAt = 1;
    s.highestLvl = last;
    s.position = { size: 20, entry: 130 };
    setArmed(s, true);
    const bunch = roundPrice(lv.sell * SPCX.defaultFactor, SPCX.priceDecimals);
    const junk = roundPrice(bunch * 1.002, SPCX.priceDecimals);
    const probe = roundPrice(lv.sell * 1.02, SPCX.priceDecimals);
    step(s, {
      now: 2_000,
      mark: 140.2,
      live: liveAccount({
        equity: 8_000,
        position: { size: 20, entry: 130 },
        positionNotional: 2800,
        orders: [
          ord("ask-lvl", "sell", lv.sell, 0.18, { holdUntilFill: false }),
          ord("ask-bunch", "sell", bunch, 0.4, { holdUntilFill: false }),
          ord("ask-junk", "sell", junk, 0.18, { holdUntilFill: false }),
          ord("ask-probe", "sell", probe, 0.18, { impulseProbe: true, holdUntilFill: false }),
        ],
      }),
    });
    assert.equal(s.impulse, "none");
    assert.ok(s.orders.some((o) => o.id === "ask-lvl"));
    assert.ok(!s.orders.some((o) => o.id === "ask-bunch"), "one rung off the ±1 is a second sell");
    assert.ok(!s.orders.some((o) => o.id === "ask-probe"), "stale probe is not a third sell");
    assert.ok(!s.orders.some((o) => o.id === "ask-junk"));
    assert.equal(s.orders.filter((o) => o.side === "sell" && o.mine !== false).length, 1);
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "ask-junk"));
  });

  it("GEV cool after a move wider than the rung places the order and moves last fill", () => {
    const s = createInitialState({ market: GEV, startingEquity: 10_000 });
    s.lastFillPrice = 650;
    s.lastFillAt = 1;
    s.highestLvl = 650;
    s.position = { size: 0.2, entry: 640 };
    setArmed(s, true);
    const up = roundPrice(650 * 1.014, GEV.priceDecimals);
    const live = (mark: number) =>
      liveAccount({
        equity: 10_000,
        position: { size: 0.2, entry: 640 },
        positionNotional: 0.2 * mark,
        orders: [],
      });
    step(s, { now: 10_000, mark: up, live: live(up) });
    assert.equal(s.impulse, "buy");
    assert.ok((Math.abs(up - 650) / 650) * 100 >= GEV.impulseTriggerPct);
    const cooled = roundPrice(up * (1 - 0.0085), GEV.priceDecimals);
    step(s, { now: 12_000, mark: cooled, live: live(cooled) });
    assert.equal(s.impulse, "none");
    assert.ok(!s.orders.some((o) => o.holdUntilFill), "the end is under one 0.80% level, so no bunch");
    assert.ok(Math.abs((s.lastFillPrice ?? 0) - 650) < 0.2, "last fill stays, the end was not a full level");
    assert.ok(s.orders.some((o) => !o.holdUntilFill && o.side === "sell" && o.price > cooled), "the ±1 sell is restored above the mark");
  });

  it("GEV cool recenters last fill when the reduce bunch is below the exchange min", () => {
    const s = createInitialState({ market: GEV, startingEquity: 10_000 });
    s.lastFillPrice = 650;
    s.lastFillAt = 1;
    s.highestLvl = 650;
    s.position = { size: 0.004, entry: 640 };
    setArmed(s, true);
    const up = roundPrice(650 * 1.014, GEV.priceDecimals);
    const live = (mark: number, orders: typeof s.orders = []) =>
      liveAccount({
        equity: 10_000,
        position: { size: 0.004, entry: 640 },
        positionNotional: 0.004 * mark,
        orders,
      });
    step(s, { now: 10_000, mark: up, live: live(up) });
    assert.equal(s.impulse, "buy");
    const cooled = roundPrice(up * (1 - 0.0085), GEV.priceDecimals);
    step(s, { now: 12_000, mark: cooled, live: live(cooled) });
    assert.equal(s.impulse, "none");
    assert.ok(Math.abs((s.lastFillPrice ?? 0) - 650) < 0.2, "under one full level, the anchor stays on the last fill");
    assert.ok(s.actions.some((a) => a.type === "place" && a.side === "buy"), "±1 buy is placed around the last fill");
  });

  it("an up-impulse probe that never rested is sent again", () => {
    const s = createInitialState({ market: BTC, startingEquity: 10_000 });
    s.lastFillPrice = 90_000;
    s.lastFillAt = 1;
    s.highestLvl = 90_000;
    s.position = { size: 0.01, entry: 88_000 };
    s.upProbe = true;
    setArmed(s, true);
    const up = roundPrice(90_000 * 1.012, BTC.priceDecimals);
    step(s, {
      now: 10_000,
      mark: up,
      live: liveAccount({
        equity: 10_000,
        position: { size: 0.01, entry: 88_000 },
        positionNotional: 0.01 * up,
        orders: [],
      }),
    });
    assert.equal(s.impulse, "buy");
    assert.ok(!s.actions.some((a) => a.type === "place" && a.why.includes("impulse-up")));
    step(s, {
      now: 10_000 + BTC.coolStallMs,
      mark: up,
      live: liveAccount({
        equity: 10_000,
        position: { size: 0.01, entry: 88_000 },
        positionNotional: 0.01 * up,
        orders: [],
      }),
    });
    assert.equal(s.impulse, "none", "15m inside one level is the BTC cool");
    assert.ok(s.orders.some((o) => o.holdUntilFill && o.side === "sell" && Math.abs(o.price - up) < 1));
    const buy = s.orders.find((o) => o.side === "buy" && !o.holdUntilFill && o.price < up);
    assert.ok(buy, "stall cool closes the impulse and the normal buy sits under the mark");
    assert.ok((buy!.notional ?? 0) <= 40, "the buy under is one level, not a 3-pack at the high");
  });

  it("a finished campaign with no hold left can impulse again", () => {
    const s = createInitialState({ market: XAU, startingEquity: 10_000 });
    s.lastFillPrice = 4400;
    s.lastFillAt = 1;
    s.highestLvl = 4400;
    s.impulseAnchor = 4400;
    s.position = { size: 0.05, entry: 4300 };
    s.campaignBunched = true;
    s.campaignSide = "buy";
    s.campaignOrigin = 4400;
    setArmed(s, true);
    const up = roundPrice(4400 * 1.008, XAU.priceDecimals);
    step(s, {
      now: 10_000,
      mark: up,
      live: liveAccount({
        equity: 10_000,
        position: { size: 0.05, entry: 4300 },
        positionNotional: 0.05 * up,
        orders: [],
      }),
    });
    assert.equal(s.campaignBunched, false);
    assert.equal(s.impulse, "buy");
    assert.ok(!s.actions.some((a) => a.type === "place"), "a new leg still waits for a cool");
  });

  it("a cool that did not make a level keeps the restored ±1", () => {
    const s = createInitialState({ market: XAU, startingEquity: 10_000 });
    const mark = 3601;
    s.lastFillPrice = 3590;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.position = { size: 0.05, entry: 3500 };
    s.positionTracked = true;
    s.impulse = "buy";
    s.impulseOrigin = 3520;
    s.impulseExtreme = mark;
    s.campaignSide = "buy";
    s.campaignOrigin = 3520;
    s.campaignExtreme = mark;
    s.campaignBunched = false;
    s.stallSince = 1_000;
    s.stallHigh = mark;
    s.stallLow = mark;
    setArmed(s, true);
    const live = liveAccount({
      equity: 10_000,
      position: { size: 0.05, entry: 3500 },
      positionNotional: 0.05 * mark,
      orders: [],
    });
    step(s, { now: 1_000 + XAU.coolStallMs, mark, live });
    assert.equal(s.impulse, "none");
    assert.equal(s.campaignBunched, true, "the same campaign does not start again");
    const restored = s.orders.filter((o) => !o.holdUntilFill);
    assert.ok(restored.length > 0, "the ±1 is put back");
    step(s, { now: 2_000 + XAU.coolStallMs, mark, live });
    assert.equal(s.impulse, "none", "still inside the last level, so the impulse stays off");
    assert.ok(
      !s.actions.some((a) => a.type === "cancel" && a.why === "impulse — off the knife"),
      "maintain does not take off what restore just put back",
    );
  });

  it("a leg inside one level does not cancel the ±1 and place it again", () => {
    const s = createInitialState({ market: XAU, startingEquity: 10_000 });
    const last = 3600;
    const mark = 3601;
    const pair = levelsFromAnchor(last, XAU, XAU.defaultFactor);
    s.lastFillPrice = last;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.position = { size: 0.05, entry: 3500 };
    s.positionTracked = true;
    s.campaignSide = "buy";
    s.campaignOrigin = 3520;
    s.campaignExtreme = last;
    s.campaignBunched = false;
    const sell = { id: "s1", side: "sell" as const, price: pair.sell, qty: 0.007, notional: 25, placedAt: 1, mine: true };
    const buy = { id: "b1", side: "buy" as const, price: pair.buy, qty: 0.007, notional: 25, placedAt: 1, mine: true };
    setArmed(s, true);
    const live = (orders: GridOrder[]) =>
      liveAccount({
        equity: 10_000,
        position: { size: 0.05, entry: 3500 },
        positionNotional: 0.05 * mark,
        orders,
      });
    step(s, { now: 2_000, mark, live: live([buy, sell]) });
    assert.equal(s.impulse, "buy");
    assert.ok(!s.actions.some((a) => a.type === "cancel" && a.orderId === "s1"), "inside one level the sell stays");
    step(s, { now: 2_000 + XAU.coolStallMs, mark, live: live([buy, sell]) });
    assert.equal(s.impulse, "none");
    assert.ok(
      !s.actions.some((a) => a.type === "place" && a.side === "sell" && Math.abs(a.price - pair.sell) < 0.01),
      "the cool does not place the same sell again",
    );
  });
});

function journalRow(partial: Partial<OrderRecord> & Pick<OrderRecord, "id" | "side" | "price" | "qty">): OrderRecord {
  return {
    exchangeId: partial.exchangeId ?? partial.id,
    symbol: partial.symbol ?? "GEV",
    notional: partial.notional ?? partial.price * partial.qty,
    reduceOnly: partial.reduceOnly ?? false,
    why: partial.why ?? "maintain ±1",
    impulse: partial.impulse ?? "none",
    impulsePct: partial.impulsePct ?? 0,
    impulsePctAtPlace: partial.impulsePctAtPlace ?? 0,
    placedAt: partial.placedAt ?? 1_000,
    mark: partial.mark ?? partial.price,
    status: partial.status ?? "open",
    closedAt: partial.closedAt ?? null,
    closePx: partial.closePx ?? null,
    pnl: partial.pnl ?? null,
    ...partial,
  };
}

describe("order book survives restart", () => {
  it("two open rows on one side are two orders, and the extra is cancelled", () => {
    const s = createInitialState({ market: ANT });
    s.lastFillPrice = 133;
    s.lastFillAt = 1;
    s.highestLvl = 133;
    s.position = { size: 1, entry: 130 };
    s.positionTracked = true;
    setArmed(s, true);
    restoreOrderLog(s, [
      journalRow({ id: "ANT-1-1", exchangeId: "ex-a", symbol: "ANT", side: "buy", price: 131.8, qty: 0.19 }),
      journalRow({ id: "ANT-1-2", exchangeId: "ex-b", symbol: "ANT", side: "buy", price: 130.72, qty: 0.19 }),
    ]);
    step(s, {
      now: 50_000,
      mark: 133.3,
      live: liveAccount({
        equity: 10_000,
        position: { size: 1, entry: 130 },
        positionNotional: 133.3,
        orders: [
          { id: "ex-a", side: "buy", price: 131.8, qty: 0.19, notional: 25, placedAt: 1_000, mine: false },
          { id: "ex-b", side: "buy", price: 130.72, qty: 0.19, notional: 25, placedAt: 1_000, mine: false },
        ],
      }),
    });
    const openBuys = s.orderLog.filter((r) => r.status === "open" && r.side === "buy" && (r.exchangeId === "ex-a" || r.exchangeId === "ex-b"));
    assert.equal(openBuys.length, 0, "neither resting bid is the live level, so both rows close");
    const cancels = s.actions.filter((a) => a.type === "cancel");
    assert.ok(cancels.some((a) => a.orderId === "ex-a"));
    assert.ok(cancels.some((a) => a.orderId === "ex-b"));
    assert.equal(s.orderLog.filter((r) => r.id === "ANT-1-1" || r.id === "ANT-1-2").length, 2);
  });

  it("keeps the same open row when the order is still on the book", () => {
    const s = createInitialState({ market: GEV });
    s.lastFillPrice = 650;
    s.position = { size: 0.2, entry: 640 };
    s.positionTracked = true;
    restoreOrderLog(s, [journalRow({ id: "GEV-1000-4", exchangeId: "ex-1", side: "sell", price: 655, qty: 0.04 })]);
    step(s, {
      now: 50_000,
      mark: 652,
      live: liveAccount({
        equity: 10_000,
        position: { size: 0.2, entry: 640 },
        positionNotional: 130.4,
        orders: [{ id: "ex-1", side: "sell", price: 655, qty: 0.04, notional: 26.2, placedAt: 1_000, mine: true }],
      }),
    });
    const row = s.orderLog.find((r) => r.id === "GEV-1000-4");
    assert.equal(row?.status, "open");
    assert.equal(s.orderLog.filter((r) => r.id === "GEV-1000-4").length, 1);
    assert.equal(s.orders.find((o) => o.id === "ex-1")?.journalId, "GEV-1000-4");
    assert.equal(s.orderEvents.filter((e) => e.event === "filled" || e.event === "canceled").length, 0);
  });

  it("counts a fill that happened while down when the saved position moved", () => {
    const s = createInitialState({ market: GEV });
    s.lastFillPrice = 650;
    s.position = { size: 0.2, entry: 640 };
    s.positionTracked = true;
    restoreOrderLog(s, [journalRow({ id: "GEV-1000-4", exchangeId: "ex-1", side: "sell", price: 655, qty: 0.04, reduceOnly: true })]);
    step(s, {
      now: 50_000,
      mark: 648,
      live: liveAccount({
        equity: 10_000,
        position: { size: 0.16, entry: 640 },
        positionNotional: 103.68,
        orders: [],
      }),
    });
    const row = s.orderLog.find((r) => r.id === "GEV-1000-4");
    assert.equal(row?.status, "filled", "price came back under the sell, but the position shrank");
    assert.equal(row?.closePx, 655);
    assert.ok((row?.pnl ?? 0) > 0);
    assert.ok(s.orderEvents.some((e) => e.id === "GEV-1000-4" && e.event === "filled"));
    assert.equal(s.orderLog.filter((r) => r.status === "open" && r.side === "sell" && r.price === 655).length, 0);
  });

  it("does not call it a fill when the position did not move", () => {
    const s = createInitialState({ market: GEV });
    s.lastFillPrice = 650;
    s.position = { size: 0.2, entry: 640 };
    s.positionTracked = true;
    restoreOrderLog(s, [journalRow({ id: "GEV-1000-4", exchangeId: "ex-1", side: "sell", price: 640, qty: 0.04 })]);
    step(s, {
      now: 50_000,
      mark: 660,
      live: liveAccount({
        equity: 10_000,
        position: { size: 0.2, entry: 640 },
        positionNotional: 132,
        orders: [],
      }),
    });
    assert.equal(s.orderLog.find((r) => r.id === "GEV-1000-4")?.status, "canceled");
    assert.ok(!s.orderEvents.some((e) => e.event === "filled"));
  });

  it("before a position baseline, price through a gone order is not a fill", () => {
    const s = createInitialState({ market: GEV });
    restoreOrderLog(s, [journalRow({ id: "GEV-1000-2", exchangeId: "ex-9", side: "buy", price: 100, qty: 0.2 })]);
    step(s, {
      now: 50_000,
      mark: 90,
      live: liveAccount({
        equity: 10_000,
        position: { size: 0.2, entry: 100 },
        positionNotional: 18,
        orders: [],
      }),
    });
    assert.notEqual(s.orderLog.find((r) => r.id === "GEV-1000-2")?.status, "filled");
  });

  it("a pending send that never landed is canceled, not left open", () => {
    const s = createInitialState({ market: GEV });
    s.position = { size: 0.2, entry: 640 };
    s.positionTracked = true;
    restoreOrderLog(s, [
      journalRow({
        id: "GEV-1000-3",
        exchangeId: "pending:9",
        side: "buy",
        price: 640,
        qty: 0.04,
        placedAt: 1_000,
      }),
    ]);
    step(s, {
      now: 60_000,
      mark: 650,
      live: liveAccount({
        equity: 10_000,
        position: { size: 0.2, entry: 640 },
        positionNotional: 130,
        orders: [],
      }),
    });
    assert.equal(s.orderLog.find((r) => r.id === "GEV-1000-3")?.status, "canceled");
  });

  it("a retry after restart edits forward with a new id, not the closed row", () => {
    const s = createInitialState({ market: GEV });
    s.lastFillPrice = 650;
    s.highestLvl = 650;
    restoreOrderLog(s, [journalRow({ id: "GEV-1000-7", side: "buy", price: 640, qty: 0.04, status: "filled" })]);
    assert.equal(s.journalSeq, 8);
    setArmed(s, true);
    step(s, {
      now: 80_000,
      mark: 650,
      live: liveAccount({
        equity: 10_000,
        position: { size: 0, entry: 0 },
        orders: [],
      }),
    });
    const placed = s.orderLog.find((r) => r.status === "open");
    assert.ok(placed);
    assert.notEqual(placed.id, "GEV-1000-7");
    assert.equal(placed.id, "GEV-80000-8");
    assert.equal(s.orderLog.find((r) => r.id === "GEV-1000-7")?.status, "filled");
  });

  it("keeps every saved order after a restart", () => {
    const s = createInitialState({ market: GEV });
    const rows = Array.from({ length: 4500 }, (_, i) =>
      journalRow({ id: `GEV-1-${i}`, exchangeId: `ex-${i}`, side: "buy", price: 100 + i * 0.01, qty: 0.04, status: "canceled" }),
    );
    const n = restoreOrderLog(s, rows);
    assert.equal(n, 4500);
    assert.equal(s.orderLog.filter((r) => r.exchangeId === "ex-0").length, 1);
    assert.equal(s.orderLog.filter((r) => r.exchangeId === "ex-4499").length, 1);
  });
});

describe("partial ±1", () => {
  function book(orders: GridOrder[], size: number, entry: number) {
    return liveAccount({
      equity: 10_000,
      position: { size, entry },
      positionNotional: size * entry,
      orders,
    });
  }

  it("sums a partial and, at $12, sells that piece on the last full level", () => {
    const s = createInitialState({ market: NATGAS, startingEquity: 10_000 });
    const last = 3;
    const buyPx = downLevel(last, NATGAS.defaultFactor, NATGAS.priceDecimals);
    const sellPx = levelsFromAnchor(last, NATGAS, NATGAS.defaultFactor).sell;
    s.lastFillPrice = last;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.position = { size: 20, entry: last };
    s.positionTracked = true;
    const buy = { id: "b1", side: "buy" as const, price: buyPx, qty: 10, notional: 10 * buyPx, placedAt: 1, mine: true };
    const sell = { id: "s1", side: "sell" as const, price: sellPx, qty: 8, notional: 8 * sellPx, placedAt: 1, mine: true };
    setArmed(s, true);
    step(s, { now: 2_000, mark: 2.99, live: book([buy, sell], 20, last) });
    const small = { ...buy, qty: 9.5, notional: 9.5 * buyPx };
    step(s, { now: 4_000, mark: 2.99, live: book([small, sell], 20.5, last) });
    assert.ok((s.partialClip?.filledUsd ?? 0) < 12);
    assert.ok(!s.actions.some((a) => a.type === "place" && a.why === "partial opposite"));
    const half = { ...buy, qty: 5, notional: 5 * buyPx };
    step(s, { now: 6_000, mark: 2.99, live: book([half, sell], 25, last) });
    assert.ok((s.partialClip?.filledUsd ?? 0) >= 12);
    const hedge = s.actions.find((a) => a.type === "place" && a.why === "partial opposite");
    assert.ok(hedge && hedge.side === "sell");
    assert.ok(hedge && Math.abs(hedge.price - last) < 1e-9, "the piece sits on the last full level");
    assert.equal(s.lastFillPrice, last, "a partial is not a new level");
    assert.ok(s.orders.some((o) => o.id === "b1"), "the remainder stays on the exchange id");
  });

  it("a partial that then fills replaces the opposite with a full ±1", () => {
    const s = createInitialState({ market: NATGAS, startingEquity: 10_000 });
    const last = 3;
    const buyPx = downLevel(last, NATGAS.defaultFactor, NATGAS.priceDecimals);
    const sellPx = levelsFromAnchor(last, NATGAS, NATGAS.defaultFactor).sell;
    s.lastFillPrice = last;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.position = { size: 20, entry: last };
    s.positionTracked = true;
    const buy = { id: "b1", side: "buy" as const, price: buyPx, qty: 10, notional: 30, placedAt: 1, mine: true };
    const sell = { id: "s1", side: "sell" as const, price: sellPx, qty: 8, notional: 24, placedAt: 1, mine: true };
    setArmed(s, true);
    step(s, { now: 2_000, mark: 2.99, live: book([buy, sell], 20, last) });
    step(s, { now: 4_000, mark: 2.99, live: book([{ ...buy, qty: 5 }, sell], 25, last) });
    const hedge = s.orders.find((o) => o.partialHedge);
    assert.ok(hedge);
    step(s, { now: 6_000, mark: buyPx, live: book([sell, hedge], 30, last) });
    assert.equal(s.partialClip, null);
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === hedge.id));
    assert.ok(Math.abs((s.lastFillPrice ?? 0) - buyPx) < 1e-6, "the full fill is the new level");
  });

  it("if the opposite fills first, the leftover partial is restored as a full ±1", () => {
    const s = createInitialState({ market: NATGAS, startingEquity: 10_000 });
    const last = 3;
    const buyPx = downLevel(last, NATGAS.defaultFactor, NATGAS.priceDecimals);
    const sellPx = levelsFromAnchor(last, NATGAS, NATGAS.defaultFactor).sell;
    s.lastFillPrice = last;
    s.lastFillSide = "buy";
    s.lastFillAt = 1;
    s.position = { size: 20, entry: last };
    s.positionTracked = true;
    const buy = { id: "b1", side: "buy" as const, price: buyPx, qty: 10, notional: 30, placedAt: 1, mine: true };
    const sell = { id: "s1", side: "sell" as const, price: sellPx, qty: 8, notional: 24, placedAt: 1, mine: true };
    setArmed(s, true);
    step(s, { now: 2_000, mark: 2.99, live: book([buy, sell], 20, last) });
    step(s, { now: 4_000, mark: 2.99, live: book([{ ...buy, qty: 5 }, sell], 25, last) });
    const hedge = s.orders.find((o) => o.partialHedge);
    assert.ok(hedge);
    const liveHedge = { ...hedge, id: "h1" };
    step(s, { now: 6_000, mark: 2.99, live: book([{ ...buy, qty: 5 }, sell, liveHedge], 25, last) });
    step(s, { now: 8_000, mark: 2.99, live: book([{ ...buy, qty: 5 }, sell], 20, last) });
    assert.equal(s.partialClip, null);
    assert.equal(s.lastFillPrice, last, "the opposite filled on the old level");
    assert.ok(s.actions.some((a) => a.type === "cancel" && a.orderId === "b1"), "the leftover partial comes off");
    step(s, { now: 10_000, mark: 2.99, live: book([sell], 20, last) });
    assert.ok(
      s.actions.some((a) => a.type === "place" && a.side === "buy" && Math.abs(a.price - buyPx) < 1e-6),
      "a full buy is restored once the leftover is off",
    );
  });
});
