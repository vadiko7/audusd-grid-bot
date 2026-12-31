import { AUDUSD, type MarketProfile } from "./markets.ts";
import { ADVERSE_STEPS, ORDER_NOTIONAL, PRICE_DECIMALS, SIZE_DECIMALS } from "./constants.ts";

export function roundTo(value: number, decimals: number): number {
  const m = 10 ** decimals;
  return Math.round(value * m) / m;
}

export function roundPrice(price: number, decimals = PRICE_DECIMALS): number {
  return roundTo(price, decimals);
}

export function roundQty(qty: number, decimals = SIZE_DECIMALS): number {
  return roundTo(qty, decimals);
}

export function baseQty(mark: number, notional = ORDER_NOTIONAL, sizeDecimals = SIZE_DECIMALS): number {
  if (mark <= 0 || notional <= 0) return 0;
  return roundQty(notional / mark, sizeDecimals);
}

export function factorFromSpacing(spacingPct: number): number {
  return 1 + spacingPct / 100;
}

export function upLevel(price: number, factor: number, priceDecimals = PRICE_DECIMALS): number {
  return roundPrice(price * factor, priceDecimals);
}

export function downLevel(price: number, factor: number, priceDecimals = PRICE_DECIMALS): number {
  return roundPrice(price / factor, priceDecimals);
}

export function tpFactorOf(market: MarketProfile, entryFactor: number): number {
  const steps = market.tpSteps ?? 1.1;
  if (entryFactor > 1 && steps > 0) return entryFactor ** steps;
  return market.tpFactor && market.tpFactor > 1 ? market.tpFactor : entryFactor;
}

/** The take-profit side uses 1.1. A long's sell, a short's buy. The entry side uses one level. */
function stepFactor(market: MarketProfile, entryFactor: number, side: "buy" | "sell"): number {
  const tp = side === "sell" ? market.prefer === "long" : market.prefer !== "long";
  return tp ? tpFactorOf(market, entryFactor) : entryFactor;
}

export function levelsFromAnchor(
  anchor: number,
  market: MarketProfile,
  entryFactor: number,
): { sell: number; buy: number } {
  const d = market.priceDecimals;
  return {
    buy: downLevel(anchor, stepFactor(market, entryFactor, "buy"), d),
    sell: upLevel(anchor, stepFactor(market, entryFactor, "sell"), d),
  };
}

/** The center that this ±1 was placed from. A buy steps up. A sell steps down. */
export function centerFromLevel(
  price: number,
  side: "buy" | "sell",
  market: MarketProfile,
  entryFactor: number,
): number {
  const factor = stepFactor(market, entryFactor, side);
  const d = market.priceDecimals;
  return side === "buy" ? upLevel(price, factor, d) : downLevel(price, factor, d);
}

export function proximityPct(spacingPct: number, market: MarketProfile = AUDUSD): number {
  return market.proximityMult * spacingPct;
}

export function inProximity(price: number, target: number, proxPct: number): boolean {
  if (target <= 0) return false;
  return Math.abs(price - target) / target <= proxPct / 100;
}

export function sameRung(price: number, target: number, factor: number): boolean {
  if (target <= 0 || price <= 0 || factor <= 1) return false;
  return stepsAway(price, target, factor) < 0.08;
}

export function stepsAway(from: number, to: number, factor: number): number {
  if (from <= 0 || to <= 0 || factor <= 1) return 0;
  return Math.abs(Math.log(to / from) / Math.log(factor));
}

export function adverseAgainstShort(anchor: number, mark: number, factor: number, steps = ADVERSE_STEPS): boolean {
  if (anchor <= 0 || mark <= anchor) return false;
  return stepsAway(anchor, mark, factor) >= steps;
}

export function adverseAgainstLong(anchor: number, mark: number, factor: number, steps = ADVERSE_STEPS): boolean {
  if (anchor <= 0 || mark >= anchor) return false;
  return stepsAway(anchor, mark, factor) >= steps;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function signedSize(side: "buy" | "sell", qty: number): number {
  return side === "buy" ? qty : -qty;
}
