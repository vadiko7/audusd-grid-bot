export const LIGHTER_REST = "https://mainnet.zklighter.elliot.ai";
export const LIGHTER_WS = "wss://mainnet.zklighter.elliot.ai/stream";

export type Prefer = "long" | "short";
export type GridStrategy = "classic" | "accumulate";

export type MarketProfile = {
  symbol: string;
  marketId: number;
  prefer: Prefer;
  strategy: GridStrategy;
  maxLeverage: number;
  orderNotional: number;
  priceDecimals: number;
  sizeDecimals: number;
  defaultSpacingPct: number;
  defaultFactor: number;
  /** Take-profit side as a multiple of the entry step (sell for longs, buy for shorts). */
  tpSteps?: number;
  tpSpacingPct?: number;
  tpFactor?: number;
  atrSpacingMult: number;
  spacingMinPct: number;
  spacingMaxPct: number;
  spacingChangeThresholdPct: number;
  lowSpacingPct: number;
  highSpacingPct: number;
  regimeLow: number;
  regimeHigh: number;
  regimeExtreme: number;
  impulseTriggerPct: number;
  /** End the leg on a retrace from the extreme. Most books: 70% of one rung. NATGAS is 0.25%. */
  impulseCoolPct: number;
  impulseWindowMs: number;
  proximityMult: number;
  proximityMinPct: number;
  proximityMaxPct: number;
  adverseSteps: number;
  baseCycleMs: number;
  elevatedCycleMs: number;
  /** Long-accumulate: max long notional as a multiple of equity. */
  buyCapEquityMult?: number;
  /** Reduce-only sell fraction of ticket at/above highest_lvl. */
  harvestSellFrac?: number;
  /** Reduce-only sell fraction of ticket below highest_lvl. */
  reloadSellFrac?: number;
  minQuoteNotional?: number;
  minBaseAmount?: number;
  /** Target sleeve as a fraction of Lighter full equity (weights sum to 0.90). */
  weight?: number;
  /** w_i = position_notional / full_equity. Underweight when ≤ bandLow. */
  bandLow?: number;
  /** Informational. Does not block buys or change sell size. */
  bandHigh?: number;
};

/** Unallocated cash sleeve as a fraction of Lighter full equity. Weights sum to 0.90; this is the rest. */
export const CASH_SLEEVE_FRAC = 0.1;

/** AUDUSD Short Geometric Grid */
export const AUDUSD: MarketProfile = {
  symbol: "AUDUSD",
  marketId: 106,
  prefer: "short",
  strategy: "classic",
  maxLeverage: 25,
  orderNotional: 25,
  priceDecimals: 5,
  sizeDecimals: 1,
  defaultSpacingPct: 0.05,
  defaultFactor: 1.0005,
  tpSteps: 1.1,
  tpFactor: 1.00055,
  atrSpacingMult: 0.8,
  spacingMinPct: 0.05,
  spacingMaxPct: 0.05,
  spacingChangeThresholdPct: 0.1,
  lowSpacingPct: 0.05,
  highSpacingPct: 0.05,
  regimeLow: 0.45,
  regimeHigh: 0.8,
  regimeExtreme: 1.2,
  impulseTriggerPct: 0.14,
  impulseCoolPct: 0.035,
  impulseWindowMs: 50_000,
  proximityMult: 1.25,
  proximityMinPct: 0.0625,
  proximityMaxPct: 0.0625,
  adverseSteps: 1.75,
  baseCycleMs: 2_000,
  elevatedCycleMs: 300,
  minQuoteNotional: 10,
  minBaseAmount: 7.5,
};

/** NATGAS Long Geometric Grid — sleeve 8.1%, band 6–12% */
export const NATGAS: MarketProfile = {
  symbol: "NATGAS",
  marketId: 158,
  prefer: "long",
  strategy: "accumulate",
  maxLeverage: 10,
  orderNotional: 25,
  priceDecimals: 4,
  sizeDecimals: 2,
  defaultSpacingPct: 0.75,
  defaultFactor: 1.0075,
  tpSteps: 1.1,
  tpFactor: 1.00825,
  atrSpacingMult: 0.55,
  spacingMinPct: 0.75,
  spacingMaxPct: 0.75,
  spacingChangeThresholdPct: 0.15,
  lowSpacingPct: 0.75,
  highSpacingPct: 0.75,
  regimeLow: 2.5,
  regimeHigh: 5.0,
  regimeExtreme: 8.0,
  impulseTriggerPct: 0.45,
  impulseCoolPct: 0.25,
  impulseWindowMs: 50_000,
  proximityMult: 1.25,
  proximityMinPct: 0.9375,
  proximityMaxPct: 0.9375,
  adverseSteps: 8,
  baseCycleMs: 2_000,
  elevatedCycleMs: 300,
  buyCapEquityMult: 3,
  harvestSellFrac: 0.25,
  reloadSellFrac: 0.9,
  minQuoteNotional: 13,
  minBaseAmount: 2,
  weight: 0.075,
  bandLow: 0.06,
  bandHigh: 0.12,
};

/** SPCX long accumulate — cap buys at 3× equity, harvest rips, no shorts */
export const SPCX: MarketProfile = {
  symbol: "SPCX",
  marketId: 194,
  prefer: "long",
  strategy: "accumulate",
  maxLeverage: 20,
  orderNotional: 25,
  priceDecimals: 2,
  sizeDecimals: 4,
  defaultSpacingPct: 0.5,
  defaultFactor: 1.005,
  tpSteps: 1.1,
  tpFactor: 1.0055,
  atrSpacingMult: 0.55,
  spacingMinPct: 0.5,
  spacingMaxPct: 0.5,
  spacingChangeThresholdPct: 0.15,
  lowSpacingPct: 0.5,
  highSpacingPct: 0.5,
  regimeLow: 2.5,
  regimeHigh: 5.0,
  regimeExtreme: 8.0,
  impulseTriggerPct: 0.875,
  impulseCoolPct: 0.35,
  impulseWindowMs: 50_000,
  proximityMult: 1.25,
  proximityMinPct: 0.625,
  proximityMaxPct: 0.625,
  adverseSteps: 8,
  baseCycleMs: 2_000,
  elevatedCycleMs: 250,
  buyCapEquityMult: 3,
  harvestSellFrac: 0.25,
  reloadSellFrac: 0.9,
  minQuoteNotional: 13,
  minBaseAmount: 0.035,
  weight: 0.185,
  bandLow: 0.18,
  bandHigh: 0.28,
};
export const TSLA: MarketProfile = {
  symbol: "TSLA",
  marketId: 112,
  prefer: "long",
  strategy: "accumulate",
  maxLeverage: 20,
  orderNotional: 25,
  priceDecimals: 2,
  sizeDecimals: 4,
  defaultSpacingPct: 0.375,
  defaultFactor: 1.00375,
  tpSteps: 1.1,
  tpFactor: 1.00413,
  atrSpacingMult: 0.55,
  spacingMinPct: 0.375,
  spacingMaxPct: 0.375,
  spacingChangeThresholdPct: 0.15,
  lowSpacingPct: 0.375,
  highSpacingPct: 0.375,
  regimeLow: 2.5,
  regimeHigh: 5.0,
  regimeExtreme: 8.0,
  impulseTriggerPct: 0.625,
  impulseCoolPct: 0.2625,
  impulseWindowMs: 50_000,
  proximityMult: 1.25,
  proximityMinPct: 0.46875,
  proximityMaxPct: 0.46875,
  adverseSteps: 8,
  baseCycleMs: 2_000,
  elevatedCycleMs: 250,
  buyCapEquityMult: 3,
  harvestSellFrac: 0.25,
  reloadSellFrac: 0.9,
  minQuoteNotional: 13,
  minBaseAmount: 0.015,
  weight: 0.110,
  bandLow: 0.1,
  bandHigh: 0.17,
};

/** ETH long accumulate — $25, 0.40% entry, 50x, cap 3× equity */
export const ETH: MarketProfile = {
  symbol: "ETH",
  marketId: 0,
  prefer: "long",
  strategy: "accumulate",
  maxLeverage: 50,
  orderNotional: 25,
  priceDecimals: 2,
  sizeDecimals: 4,
  defaultSpacingPct: 0.4,
  defaultFactor: 1.004,
  tpSteps: 1.1,
  tpFactor: 1.0044,
  atrSpacingMult: 0.55,
  spacingMinPct: 0.4,
  spacingMaxPct: 0.4,
  spacingChangeThresholdPct: 0.15,
  lowSpacingPct: 0.4,
  highSpacingPct: 0.4,
  regimeLow: 2.5,
  regimeHigh: 5.0,
  regimeExtreme: 8.0,
  impulseTriggerPct: 0.625,
  impulseCoolPct: 0.28,
  impulseWindowMs: 50_000,
  proximityMult: 1.25,
  proximityMinPct: 0.5,
  proximityMaxPct: 0.5,
  adverseSteps: 8,
  baseCycleMs: 2_000,
  elevatedCycleMs: 250,
  buyCapEquityMult: 3,
  harvestSellFrac: 0.25,
  reloadSellFrac: 0.9,
  minQuoteNotional: 13,
  minBaseAmount: 0.002,
  weight: 0.060,
  bandLow: 0.05,
  bandHigh: 0.1,
};

/** GEV long accumulate — $25, 0.40% entry, 10x, cap 3× equity */
export const GEV: MarketProfile = {
  symbol: "GEV",
  marketId: 218,
  prefer: "long",
  strategy: "accumulate",
  maxLeverage: 10,
  orderNotional: 25,
  priceDecimals: 1,
  sizeDecimals: 5,
  defaultSpacingPct: 0.4,
  defaultFactor: 1.004,
  tpSteps: 1.1,
  tpFactor: 1.0044,
  atrSpacingMult: 0.55,
  spacingMinPct: 0.4,
  spacingMaxPct: 0.4,
  spacingChangeThresholdPct: 0.15,
  lowSpacingPct: 0.4,
  highSpacingPct: 0.4,
  regimeLow: 2.5,
  regimeHigh: 5.0,
  regimeExtreme: 8.0,
  impulseTriggerPct: 0.625,
  impulseCoolPct: 0.28,
  impulseWindowMs: 50_000,
  proximityMult: 1.25,
  proximityMinPct: 0.5,
  proximityMaxPct: 0.5,
  adverseSteps: 8,
  baseCycleMs: 2_000,
  elevatedCycleMs: 250,
  buyCapEquityMult: 3,
  harvestSellFrac: 0.25,
  reloadSellFrac: 0.9,
  minQuoteNotional: 13,
  minBaseAmount: 0.0055,
  weight: 0.170,
  bandLow: 0.16,
  bandHigh: 0.24,
};

/** XAU long accumulate — $25, 0.25% entry, 25x, cap 3× equity */
export const XAU: MarketProfile = {
  symbol: "XAU",
  marketId: 92,
  prefer: "long",
  strategy: "accumulate",
  maxLeverage: 25,
  orderNotional: 25,
  priceDecimals: 2,
  sizeDecimals: 4,
  defaultSpacingPct: 0.25,
  defaultFactor: 1.0025,
  tpSteps: 1.1,
  tpFactor: 1.00275,
  atrSpacingMult: 0.55,
  spacingMinPct: 0.25,
  spacingMaxPct: 0.25,
  spacingChangeThresholdPct: 0.15,
  lowSpacingPct: 0.25,
  highSpacingPct: 0.25,
  regimeLow: 2.5,
  regimeHigh: 5.0,
  regimeExtreme: 8.0,
  impulseTriggerPct: 0.325,
  impulseCoolPct: 0.175,
  impulseWindowMs: 50_000,
  proximityMult: 1.25,
  proximityMinPct: 0.3125,
  proximityMaxPct: 0.3125,
  adverseSteps: 8,
  baseCycleMs: 2_000,
  elevatedCycleMs: 250,
  buyCapEquityMult: 3,
  harvestSellFrac: 0.25,
  reloadSellFrac: 0.9,
  minQuoteNotional: 13,
  minBaseAmount: 0.0015,
  weight: 0.150,
  bandLow: 0.14,
  bandHigh: 0.23,
};

/** BTC long accumulate — $25, 0.30% entry, 50x, cap 3× equity */
export const BTC: MarketProfile = {
  symbol: "BTC",
  marketId: 1,
  prefer: "long",
  strategy: "accumulate",
  maxLeverage: 50,
  orderNotional: 25,
  priceDecimals: 1,
  sizeDecimals: 5,
  defaultSpacingPct: 0.3,
  defaultFactor: 1.003,
  tpSteps: 1.1,
  tpFactor: 1.0033,
  atrSpacingMult: 0.55,
  spacingMinPct: 0.3,
  spacingMaxPct: 0.3,
  spacingChangeThresholdPct: 0.15,
  lowSpacingPct: 0.3,
  highSpacingPct: 0.3,
  regimeLow: 2.5,
  regimeHigh: 5.0,
  regimeExtreme: 8.0,
  impulseTriggerPct: 0.5,
  impulseCoolPct: 0.21,
  impulseWindowMs: 50_000,
  proximityMult: 1.25,
  proximityMinPct: 0.375,
  proximityMaxPct: 0.375,
  adverseSteps: 8,
  baseCycleMs: 2_000,
  elevatedCycleMs: 250,
  buyCapEquityMult: 3,
  harvestSellFrac: 0.25,
  reloadSellFrac: 0.9,
  minQuoteNotional: 13,
  minBaseAmount: 0.00007,
  weight: 0.095,
  bandLow: 0.08,
  bandHigh: 0.15,
};

/** ANT long accumulate — $25, 0.50% entry, 10x, sleeve 5.5%, cap 3× sleeve */
export const ANT: MarketProfile = {
  symbol: "ANT",
  marketId: 10902,
  prefer: "long",
  strategy: "accumulate",
  maxLeverage: 10,
  orderNotional: 25,
  priceDecimals: 2,
  sizeDecimals: 4,
  defaultSpacingPct: 0.5,
  defaultFactor: 1.005,
  tpSteps: 1.1,
  tpFactor: 1.0055,
  atrSpacingMult: 0.55,
  spacingMinPct: 0.5,
  spacingMaxPct: 0.5,
  spacingChangeThresholdPct: 0.15,
  lowSpacingPct: 0.5,
  highSpacingPct: 0.5,
  regimeLow: 2.5,
  regimeHigh: 5.0,
  regimeExtreme: 8.0,
  impulseTriggerPct: 0.7,
  impulseCoolPct: 0.2,
  impulseWindowMs: 50_000,
  proximityMult: 1.7,
  proximityMinPct: 0.85,
  proximityMaxPct: 0.85,
  adverseSteps: 8,
  baseCycleMs: 2_000,
  elevatedCycleMs: 250,
  buyCapEquityMult: 3,
  harvestSellFrac: 0.25,
  reloadSellFrac: 0.9,
  minQuoteNotional: 13,
  minBaseAmount: 0.1,
  weight: 0.055,
  bandLow: 0.05,
  bandHigh: 0.08,
};

export const MARKETS: Record<string, MarketProfile> = {
  AUDUSD,
  NATGAS,
  SPCX,
  TSLA,
  ETH,
  GEV,
  XAU,
  BTC,
  ANT,
};

export function parseMarkets(raw: string | undefined): MarketProfile[] {
  const names = (raw || "NATGAS,SPCX,TSLA,ETH,GEV,XAU,BTC,ANT")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const out: MarketProfile[] = [];
  for (const name of names) {
    const m = MARKETS[name];
    if (!m) throw new Error(`unknown market ${name} (AUDUSD, NATGAS, SPCX, TSLA, ETH, GEV, XAU, BTC, ANT)`);
    if (!out.some((x) => x.symbol === m.symbol)) out.push(m);
  }
  if (out.length === 0) throw new Error("MARKETS is empty");
  return out;
}
