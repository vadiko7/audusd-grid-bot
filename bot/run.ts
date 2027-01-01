import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync, openSync, readSync, closeSync, statSync, createReadStream } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";
import path from "node:path";
import { parseMarkets, type MarketProfile } from "../src/lib/grid/markets.ts";
import {
  createInitialState,
  flattenAtMark,
  remainingCapacity,
  setArmed,
  setOrderNotional,
  snapshotPublic,
  step,
  buyCapUsd,
  buyUsedUsd,
  plusStatus,
  totalCapUsd,
  totalUsedUsd,
  restoreOrderLog,
} from "../src/lib/grid/engine.ts";
import type { EngineAction, EngineState, GridOrder, LiveAccount, LogLevel, OrderEvent, OrderRecord } from "../src/lib/grid/types.ts";
import { sameRung, baseQty } from "../src/lib/grid/math.ts";
import { fetchAccount, fetchActiveOrders, fetchMark, restBlockedFor, restReady, sendTx } from "./rest.ts";
import { createAuthToken, dropSigner, refreshNonce, signCancelOrder, signCreateLimit, type LighterCreds } from "./signer.ts";

const execFileAsync = promisify(execFile);

function loadDotEnv() {
  const candidates = [
    path.resolve(".env"),
    path.resolve("bot/.env"),
    path.join(path.dirname(new URL(import.meta.url).pathname), "..", ".env"),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const i = t.indexOf("=");
      if (i < 0) continue;
      const k = t.slice(0, i).trim();
      let v = t.slice(i + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (process.env[k] == null || process.env[k] === "") process.env[k] = v;
    }
    log(`loaded ${file}`);
    return file;
  }
  return null;
}

function reqEnv(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`missing ${name} in .env`);
  return v;
}

function log(message: string) {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

function fmtDur(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s >= 60) return `${Math.floor(s / 60)}m`;
  return `${s}s`;
}

function stallClockText(engine: EngineState, now: number): string {
  const limit = engine.config.market.coolStallMs;
  const dec = engine.config.market.priceDecimals;
  const hot = engine.impulse === "buy" || engine.impulse === "sell";
  if (hot && engine.stallSince != null && engine.stallHigh != null && engine.stallHigh > 0) {
    const elapsed = Math.max(0, now - engine.stallSince);
    return `clock ${fmtDur(elapsed)}/${fmtDur(limit)} extreme ${engine.stallHigh.toFixed(dec)}`;
  }
  if (engine.stallHeldExtreme != null && engine.stallHeldExtreme > 0) {
    return `slowed ${fmtDur(engine.stallHeldMs ?? 0)}/${fmtDur(limit)} extreme ${engine.stallHeldExtreme.toFixed(dec)}`;
  }
  return "clock off";
}

const envFile = loadDotEnv();
const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
const SETTINGS_PATH = path.join(ROOT, "data/settings.json");
const OWNED_PATH = path.join(ROOT, "data/owned.json");
const ORDER_CSV_PATH = path.join(ROOT, "data/orders.csv");
const ORDER_JSONL_PATH = path.join(ROOT, "data/orders.jsonl");
const BLOT_PATH = path.join(ROOT, "data/blotter.jsonl");
/** New lines are always written. Past this size, only the oldest lines that no longer fit are dropped. One line is about 1KB. */
const SEND_MAX_BYTES = 40 * 1024 * 1024;
const SEND_DROP_BYTES = 64 * 1024;
const FILL_JSONL_PATH = path.join(ROOT, "history/fills.jsonl");
const FILL_CSV_PATH = path.join(ROOT, "history/fills.csv");

const OWNED_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type SavedSettings = {
  markets?: Record<
    string,
    {
      symbol?: string;
      ticket?: number;
      weight?: number;
      band_low?: number;
      band_high?: number;
      highest_lvl?: number;
      orderNotional?: number;
      lastFillPrice?: number;
      lastFillSide?: string;
      lastFillAt?: number;
      highestLvl?: number;
      holdOrderIds?: string[];
      impulseAnchor?: number;
      campaignOrigin?: number;
      campaignSide?: string;
      campaignBunched?: boolean;
      impulse?: string;
      impulseOrigin?: number;
      impulseExtreme?: number;
      legGridFill?: number;
      lastBunchPrice?: number;
      stallSince?: number;
      stallExtreme?: number;
      plusBuy?: number;
      plusTickets?: number;
      plusSells?: number[];
      plusOpenedAt?: number;
      open_holds?: Array<{ side?: string; price?: number; qty?: number; reduceOnly?: boolean; parked?: boolean; switchLevel?: number }>;
      reliefQty?: number;
      reliefBaseline?: number;
      reliefPrice?: number;
      upProbe?: boolean;
      positionSize?: number;
      positionEntry?: number;
      positionSeen?: boolean;
      armed?: boolean;
    }
  >;
  orderNotional?: number;
};
type Owned = {
  v: 2;
  ids: Array<{ id: string; at: number }>;
  clients: Array<{ n: number; at: number }>;
  skip: Array<{ id: string; at: number }>;
};

function nowMs() {
  return Date.now();
}

function emptyOwned(): Owned {
  return { v: 2, ids: [], clients: [], skip: [] };
}

function pruneOwned(owned: Owned, now = nowMs()): Owned {
  const cut = now - OWNED_TTL_MS;
  return {
    v: 2,
    ids: owned.ids,
    clients: owned.clients,
    skip: (owned.skip ?? []).filter((x) => x.at > cut).slice(-500),
  };
}

function coerceOwned(raw: unknown): Owned {
  if (!raw || typeof raw !== "object") return emptyOwned();
  const o = raw as { v?: unknown; ids?: unknown; clients?: unknown; skip?: unknown };
  if (o.v !== 2) return emptyOwned();
  const ids: Owned["ids"] = [];
  if (Array.isArray(o.ids)) {
    for (const x of o.ids) {
      if (typeof x === "string") ids.push({ id: x, at: nowMs() });
      else if (x && typeof x === "object" && typeof (x as { id?: unknown }).id === "string") {
        const at = Number((x as { at?: unknown }).at);
        ids.push({ id: (x as { id: string }).id, at: Number.isFinite(at) ? at : nowMs() });
      }
    }
  }
  const clients: Owned["clients"] = [];
  if (Array.isArray(o.clients)) {
    for (const x of o.clients) {
      if (typeof x === "number") clients.push({ n: x, at: nowMs() });
      else if (x && typeof x === "object" && Number.isFinite(Number((x as { n?: unknown }).n))) {
        const at = Number((x as { at?: unknown }).at);
        clients.push({ n: Number((x as { n: number }).n), at: Number.isFinite(at) ? at : nowMs() });
      }
    }
  }
  const skip: Owned["skip"] = [];
  if (Array.isArray(o.skip)) {
    for (const x of o.skip) {
      if (typeof x === "string") skip.push({ id: x, at: nowMs() });
      else if (x && typeof x === "object" && typeof (x as { id?: unknown }).id === "string") {
        const at = Number((x as { at?: unknown }).at);
        skip.push({ id: (x as { id: string }).id, at: Number.isFinite(at) ? at : nowMs() });
      }
    }
  }
  return pruneOwned({ v: 2, ids, clients, skip });
}

function loadOwned(): Record<string, Owned> {
  try {
    if (!existsSync(OWNED_PATH)) return {};
    const raw = JSON.parse(readFileSync(OWNED_PATH, "utf8")) as Record<string, unknown>;
    const out: Record<string, Owned> = {};
    for (const [k, v] of Object.entries(raw)) out[k] = coerceOwned(v);
    return out;
  } catch {
    return {};
  }
}

function saveOwned() {
  mkdirSync(path.dirname(OWNED_PATH), { recursive: true });
  const dump: Record<string, Owned> = {};
  for (const b of books) dump[b.market.symbol] = b.owned;
  writeFileSync(OWNED_PATH, `${JSON.stringify(dump, null, 2)}\n`);
}

function isLoggedOrder(book: Book, id: string): boolean {
  if (book.engine.orderLog.some((r) => r.symbol === book.market.symbol && (r.exchangeId === id || r.id === id))) return true;
  for (const cells of orderRows.values()) {
    if (cells[1] !== book.market.symbol) continue;
    if (cells[0] === id || cells[17] === id) return true;
  }
  return false;
}

function isMine(owned: Owned, order: { id: string }): boolean {
  return owned.ids.some((x) => x.id === order.id);
}

function claimOwned(book: Book, order: GridOrder, ids: Map<string, number>, clients: Map<number, number>, skip: Map<string, number>, liveByClient: Map<number, number>, now: number) {
  if (skip.has(order.id)) {
    log(`${book.market.symbol} adopt ${order.id} ${order.side} ${order.price} — bot order, was skipped`);
  }
  skip.delete(order.id);
  ids.set(order.id, now);
  if (order.clientOrderIndex != null && (liveByClient.get(order.clientOrderIndex) ?? 0) === 1) {
    clients.set(order.clientOrderIndex, now);
  }
}

function isSkipped(owned: Owned, id: string): boolean {
  return owned.skip.some((x) => x.id === id);
}

function gridSized(
  order: { price: number; qty: number; notional: number },
  notional: number,
  sizeDecimals: number,
  fracs: number[] = [1],
  minQuote = 13,
): boolean {
  if (!(notional > 0) || !(order.price > 0)) return false;
  for (const f of fracs) {
    const usd = Math.max(notional * f, minQuote);
    const nOk = Math.abs(order.notional - usd) / usd <= 0.35;
    const expect = baseQty(order.price, usd, sizeDecimals);
    const qOk = expect > 0 && Math.abs(order.qty - expect) / expect <= 0.35;
    if (nOk && qOk) return true;
  }
  return false;
}

function adoptOrders(book: Book, liveOrders: GridOrder[]) {
  const now = nowMs();
  book.owned = pruneOwned(book.owned, now);
  const ids = new Map(book.owned.ids.map((x) => [x.id, x.at]));
  const clients = new Map(book.owned.clients.map((x) => [x.n, x.at]));
  const skip = new Map(book.owned.skip.map((x) => [x.id, x.at]));
  const liveByClient = new Map<number, number>();
  for (const o of liveOrders) {
    if (o.clientOrderIndex == null) continue;
    liveByClient.set(o.clientOrderIndex, (liveByClient.get(o.clientOrderIndex) ?? 0) + 1);
  }
  for (const o of liveOrders) {
    const notionals = [book.engine.config.orderNotional];
    if (book.market.orderNotional > 0 && book.market.orderNotional !== book.engine.config.orderNotional) {
      notionals.push(book.market.orderNotional);
    }
    const sized = notionals.some((n) =>
      gridSized(
        o,
        n,
        book.market.sizeDecimals,
        [1, 2, 3, book.market.harvestSellFrac ?? 0.25, book.market.reloadSellFrac ?? 0.9],
        book.market.minQuoteNotional ?? 13,
      ),
    );
    if (ids.has(o.id) || isLoggedOrder(book, o.id) || (o.clientOrderIndex != null && clients.has(o.clientOrderIndex))) {
      claimOwned(book, o, ids, clients, skip, liveByClient, now);
      continue;
    }
    // Ticket / 25% / 90% clips are this bot's, even if an earlier poll parked them in skip.
    // Odd-size manuals stay skipped and are never cancelled.
    if (sized) {
      claimOwned(book, o, ids, clients, skip, liveByClient, now);
      continue;
    }
    skip.set(o.id, now);
  }
  book.owned = pruneOwned({
    v: 2,
    ids: [...ids.entries()].map(([id, at]) => ({ id, at })),
    clients: [...clients.entries()].map(([n, at]) => ({ n, at })),
    skip: [...skip.entries()].map(([id, at]) => ({ id, at })),
  }, now);
  saveOwned();
}

function loadSettings(): SavedSettings {
  try {
    if (!existsSync(SETTINGS_PATH)) return {};
    return JSON.parse(readFileSync(SETTINGS_PATH, "utf8")) as SavedSettings;
  } catch {
    return {};
  }
}

function saveSettings(book: {
  market: MarketProfile;
  engine: {
    config: { orderNotional: number; market: MarketProfile };
    lastFillPrice: number | null;
    lastFillSide: string | null;
    lastFillAt: number | null;
    highestLvl: number | null;
    holdIds: string[];
    impulseAnchor: number | null;
    campaignOrigin: number | null;
    campaignSide: string | null;
    campaignBunched: boolean;
    impulse: string;
    impulseOrigin: number | null;
    impulseExtreme: number | null;
    legGridFill: number | null;
    lastBunchPrice: number | null;
    stallSince: number | null;
    stallHigh: number | null;
    plusPack: { buyPrice: number; tickets: number; sellPrices: number[]; openedAt: number; bought: boolean; filled: number; sold: number } | null;
    buyLots: Array<{ price: number; qty: number }>;
    openHolds: Array<{ side: string; price: number; qty: number; reduceOnly?: boolean; parked?: boolean }>;
    relief: { qty: number; baselinePos: number; price: number } | null;
    upProbe: boolean;
    position: { size: number; entry: number };
    positionTracked: boolean;
    accountSource: string;
  };
}) {
  mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
  const prev = loadSettings();
  const markets = { ...(prev.markets ?? {}) };
  const m = book.engine.config.market;
  const ticket = book.engine.config.orderNotional;
  markets[book.market.symbol] = {
    ...(markets[book.market.symbol] ?? {}),
    symbol: m.symbol,
    ticket,
    weight: m.weight,
    band_low: m.bandLow,
    band_high: m.bandHigh,
    highest_lvl: book.engine.highestLvl ?? undefined,
    orderNotional: ticket,
    lastFillPrice: book.engine.lastFillPrice ?? undefined,
    lastFillSide: book.engine.lastFillSide ?? undefined,
    lastFillAt: book.engine.lastFillAt ?? undefined,
    highestLvl: book.engine.highestLvl ?? undefined,
    holdOrderIds: book.engine.holdIds.length ? book.engine.holdIds : undefined,
    impulseAnchor: book.engine.impulseAnchor ?? undefined,
    campaignOrigin: book.engine.campaignOrigin ?? undefined,
    campaignSide: book.engine.campaignSide ?? undefined,
    campaignBunched: book.engine.campaignBunched || undefined,
    impulse: book.engine.impulse !== "none" ? book.engine.impulse : undefined,
    impulseOrigin: book.engine.impulseOrigin ?? undefined,
    impulseExtreme: book.engine.impulseExtreme ?? undefined,
    legGridFill: book.engine.legGridFill ?? undefined,
    lastBunchPrice: book.engine.lastBunchPrice ?? undefined,
    stallSince: book.engine.stallSince ?? undefined,
    stallExtreme: book.engine.stallHigh ?? book.engine.stallHeldExtreme ?? undefined,
    stallHeldMs: book.engine.stallHeldMs ?? undefined,
    plusBuy: book.engine.plusPack?.buyPrice,
    plusTickets: book.engine.plusPack?.tickets,
    plusSells: book.engine.plusPack?.sellPrices,
    plusOpenedAt: book.engine.plusPack?.openedAt,
    plusBought: book.engine.plusPack?.bought || undefined,
    plusFilled: book.engine.plusPack?.filled || undefined,
    plusSold: book.engine.plusPack?.sold || undefined,
    buyTickets: book.engine.buyTickets || undefined,
    buyLots: book.engine.buyLots.length ? book.engine.buyLots : undefined,
    bunchTickets: book.engine.bunchTickets || undefined,
    open_holds: book.engine.openHolds.length
      ? book.engine.openHolds.map((t) => ({
          side: t.side,
          price: t.price,
          qty: t.qty,
          reduceOnly: t.reduceOnly || undefined,
          parked: t.parked || undefined,
          switchLevel: t.switchLevel || undefined,
        }))
      : undefined,
    reliefQty: book.engine.relief?.qty,
    reliefBaseline: book.engine.relief?.baselinePos,
    reliefPrice: book.engine.relief?.price,
    upProbe: book.engine.upProbe || undefined,
    positionSize: book.engine.positionTracked ? book.engine.position.size : undefined,
    positionEntry: book.engine.positionTracked ? book.engine.position.entry : undefined,
    positionSeen: book.engine.positionTracked || undefined,
    armed: book.engine.config.armed,
  };
  writeFileSync(SETTINGS_PATH, `${JSON.stringify({ ...prev, markets }, null, 2)}\n`);
}

function parseNotional(raw: unknown): number | null {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n < 10 || n > 10_000) return null;
  return n;
}

const creds: LighterCreds = {
  accountIndex: Number(reqEnv("LIGHTER_ACCOUNT_INDEX")),
  apiKeyIndex: Number(process.env.LIGHTER_API_KEY_INDEX || "4"),
  privateKey: reqEnv("LIGHTER_API_PRIVATE_KEY"),
};
if (!Number.isFinite(creds.accountIndex) || creds.accountIndex < 0) {
  throw new Error("LIGHTER_ACCOUNT_INDEX must be a non-negative integer");
}
if (!Number.isFinite(creds.apiKeyIndex) || creds.apiKeyIndex < 0 || creds.apiKeyIndex > 254) {
  throw new Error("LIGHTER_API_KEY_INDEX must be 0–254");
}

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || "8787");
const WANT_ARM = process.env.ARM === "1";
const saved = loadSettings();
const profiles = parseMarkets(process.env.MARKETS);

type Book = {
  market: MarketProfile;
  engine: EngineState;
  mark: number;
  markAt: number;
  live: LiveAccount | null;
  owned: Owned;
  lastManualSkip: number;
  workingAll: { id: string; notional: number }[];
  manuals: GridOrder[];
  giveUp: Set<string>;
  blotKey: string;
};

function makeBook(market: MarketProfile): Book {
  const savedM = saved.markets?.[market.symbol];
  const savedN =
    parseNotional(savedM?.ticket) ??
    parseNotional(savedM?.orderNotional) ??
    (market.symbol === "AUDUSD" ? parseNotional(saved.orderNotional) : null) ??
    parseNotional(process.env[`ORDER_NOTIONAL_${market.symbol}`]);
  const n = savedN && savedN !== 100 ? savedN : market.orderNotional;
  const engine = createInitialState({
    market,
    armed: false,
    orderNotional: n,
  });
  const fillPx = Number(saved.markets?.[market.symbol]?.lastFillPrice);
  if (Number.isFinite(fillPx) && fillPx > 0) {
    engine.lastFillPrice = fillPx;
    const side = saved.markets?.[market.symbol]?.lastFillSide;
    if (side === "buy" || side === "sell") engine.lastFillSide = side;
    const at = Number(saved.markets?.[market.symbol]?.lastFillAt);
    if (Number.isFinite(at) && at > 0) engine.lastFillAt = at;
  }
  const hi = Number(savedM?.highest_lvl ?? savedM?.highestLvl);
  if (Number.isFinite(hi) && hi > 0) engine.highestLvl = hi;
  const holds = saved.markets?.[market.symbol]?.holdOrderIds;
  if (Array.isArray(holds)) engine.holdIds = holds.filter((id) => typeof id === "string" && id.length > 0);
  const anchor = Number(savedM?.impulseAnchor);
  if (Number.isFinite(anchor) && anchor > 0) engine.impulseAnchor = anchor;
  const campaignOrigin = Number(savedM?.campaignOrigin);
  if (Number.isFinite(campaignOrigin) && campaignOrigin > 0) {
    engine.campaignOrigin = campaignOrigin;
    if (savedM?.campaignSide === "buy" || savedM?.campaignSide === "sell") engine.campaignSide = savedM.campaignSide;
  }
  if (savedM?.campaignBunched || ((savedM?.holdOrderIds?.length ?? 0) > 0 && engine.campaignSide)) {
    engine.campaignBunched = true;
  }
  if (savedM?.impulse === "buy" || savedM?.impulse === "sell") engine.impulse = savedM.impulse;
  const impulseOrigin = Number(savedM?.impulseOrigin);
  if (Number.isFinite(impulseOrigin) && impulseOrigin > 0) engine.impulseOrigin = impulseOrigin;
  const impulseExtreme = Number(savedM?.impulseExtreme);
  if (Number.isFinite(impulseExtreme) && impulseExtreme > 0) engine.impulseExtreme = impulseExtreme;
  const legGridFill = Number(savedM?.legGridFill);
  if (Number.isFinite(legGridFill) && legGridFill > 0) engine.legGridFill = legGridFill;
  const lastBunchPrice = Number(savedM?.lastBunchPrice);
  if (Number.isFinite(lastBunchPrice) && lastBunchPrice > 0) engine.lastBunchPrice = lastBunchPrice;
  const stallSince = Number(savedM?.stallSince);
  const stallExtreme = Number(savedM?.stallExtreme);
  if (Number.isFinite(stallSince) && stallSince > 0 && Number.isFinite(stallExtreme) && stallExtreme > 0) {
    engine.stallSince = stallSince;
    engine.stallHigh = stallExtreme;
    engine.stallLow = stallExtreme;
  } else if (Number.isFinite(stallExtreme) && stallExtreme > 0) {
    engine.stallHeldExtreme = stallExtreme;
    const held = Number(savedM?.stallHeldMs);
    engine.stallHeldMs = Number.isFinite(held) && held >= 0 ? held : 0;
  }
  const plusBuy = Number(savedM?.plusBuy);
  const plusTicketsN = Number(savedM?.plusTickets);
  const plusSells = Array.isArray(savedM?.plusSells) ? savedM.plusSells.map(Number).filter((n) => n > 0) : [];
  if (plusBuy > 0 && plusTicketsN > 0 && plusSells.length > 0) {
    engine.plusPack = {
      buyPrice: plusBuy,
      tickets: plusTicketsN,
      sellPrices: plusSells,
      openedAt: Number(savedM?.plusOpenedAt) > 0 ? Number(savedM?.plusOpenedAt) : 0,
      bought: savedM?.plusBought === true,
      filled: Number(savedM?.plusFilled) > 0 ? Number(savedM.plusFilled) : 0,
      sold: Number(savedM?.plusSold) > 0 ? Number(savedM.plusSold) : 0,
    };
  }
  const buyTickets = Number(savedM?.buyTickets);
  if (Number.isFinite(buyTickets) && buyTickets > 0) engine.buyTickets = buyTickets;
  if (Array.isArray(savedM?.buyLots)) {
    engine.buyLots = savedM.buyLots.flatMap((lot) => {
      const price = Number(lot?.price);
      const qty = Number(lot?.qty);
      if (!(price > 0) || !(qty > 0)) return [];
      return [{ price, qty }];
    });
  }
  const bunchTickets = Number(savedM?.bunchTickets);
  if (Number.isFinite(bunchTickets) && bunchTickets > 0) engine.bunchTickets = bunchTickets;
  if (Array.isArray(savedM?.open_holds)) {
    engine.openHolds = savedM.open_holds.flatMap((t) => {
      const price = Number(t?.price);
      const qty = Number(t?.qty);
      if ((t?.side !== "buy" && t?.side !== "sell") || !(price > 0) || !(qty > 0)) return [];
      const level = Number(t?.switchLevel);
      return [{
        side: t.side,
        price,
        qty,
        reduceOnly: t.reduceOnly || undefined,
        parked: t.parked || undefined,
        switchLevel: Number.isFinite(level) && level > 0 ? level : undefined,
        triedAt: 0,
      }];
    });
  }
  const reliefQty = Number(savedM?.reliefQty);
  const reliefBaseline = Number(savedM?.reliefBaseline);
  const reliefPrice = Number(savedM?.reliefPrice);
  if (reliefQty > 0 && reliefPrice > 0 && Number.isFinite(reliefBaseline)) {
    engine.relief = { qty: reliefQty, baselinePos: reliefBaseline, price: reliefPrice };
  }
  if (savedM?.positionSeen && Number.isFinite(Number(savedM.positionSize))) {
    const entry = Number(savedM.positionEntry);
    engine.position = { size: Number(savedM.positionSize), entry: Number.isFinite(entry) ? entry : 0 };
    engine.positionTracked = true;
  }
  const persisted = loadOwned()[market.symbol] ?? emptyOwned();
  return { market, engine, mark: 0, markAt: 0, live: null, owned: persisted, lastManualSkip: -1, workingAll: [], manuals: [], giveUp: new Set(), blotKey: "" };
}

const books = profiles.map(makeBook);
loadBlotter();
const bySymbol = new Map(books.map((b) => [b.market.symbol, b]));

function bookOf(symbol: string | null): Book | undefined {
  if (!symbol) return books[0];
  return bySymbol.get(symbol.toUpperCase());
}

let lastError: string | null = null;
let lastTx: string | null = null;
let auth: { token: string; exp: number } | null = null;
let lastAccount = 0;
let lastBeat = 0;
let wantOrderPoll = false;
let clientSeq = Date.now();
let busy = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let stopped = false;

async function ensureAuth(): Promise<string> {
  if (auth && auth.exp > Date.now() + 60_000) return auth.token;
  const token = await createAuthToken(creds);
  auth = { token, exp: Date.now() + 50 * 60_000 };
  return token;
}

async function refreshLive(book: Book) {
  const acc = await fetchAccount(creds.accountIndex, book.market.marketId);
  const token = await ensureAuth();
  const all = await fetchActiveOrders(creds.accountIndex, token, book.market);
  book.workingAll = all.map((o) => ({ id: o.id, notional: o.notional }));
  adoptOrders(book, all);
  const tagged = all.map((o) => ({ ...o, mine: isMine(book.owned, o) }));
  book.manuals = tagged.filter((o) => !o.mine);
  const skipped = book.manuals.length;
  if (skipped !== book.lastManualSkip) {
    if (skipped > 0) log(`${book.market.symbol} occupying ${skipped} non-bot order(s) — will not duplicate those rungs`);
    book.lastManualSkip = skipped;
  }
  book.live = { ...acc, orders: tagged };
}

function notePortfolioUsed() {
  let used = 0;
  for (const book of books) {
    const mark = book.mark > 0 ? book.mark : book.engine.mark;
    if (book.engine.position.size > 0 && mark > 0) used += book.engine.position.size * mark;
    for (const order of book.engine.orders) {
      if (order.side === "buy" && order.mine !== false) used += order.notional;
    }
  }
  for (const book of books) book.engine.portfolioUsedUsd = used;
}

function applySharedMargin() {
  for (const book of books) {
    if (!book.live) continue;
    let extra = 0;
    for (const other of books) {
      if (other.market.symbol === book.market.symbol) continue;
      extra += other.workingAll.reduce((s, o) => s + o.notional, 0) / other.market.maxLeverage;
    }
    book.live.foreignMargin = (book.live.foreignMargin || 0) + extra;
  }
}

let pythonSigner: "unknown" | "ok" | "missing" = "unknown";

async function cancelViaPython(marketId: number, orderId: string): Promise<"ok" | "missing" | "fail"> {
  if (pythonSigner === "missing") return "missing";
  const script = path.resolve("bot/cancel_one.py");
  const venvPy = path.resolve(".venv/bin/python");
  const py = existsSync(venvPy) ? venvPy : "python3";
  try {
    const { stdout, stderr } = await execFileAsync(py, [script, String(marketId), String(orderId)], {
      timeout: 30_000,
      env: process.env,
    });
    const out = `${stdout}\n${stderr}`;
    // Only the script's own "ok" line. An error string that happens to contain "ok" is not a cancel.
    if (/^ok\b/m.test(stdout)) {
      pythonSigner = "ok";
      return "ok";
    }
    log(`python cancel ${orderId} ${out.trim()}`);
    return "fail";
  } catch (err) {
    const e = err as { message?: string; stderr?: string };
    const msg = `${e.message ?? err}\n${e.stderr ?? ""}`;
    if (/No module named|ModuleNotFoundError/.test(msg)) {
      pythonSigner = "missing";
      log("python lighter SDK missing — run: python3 -m venv .venv && .venv/bin/pip install git+https://github.com/elliottech/lighter-python.git");
      return "missing";
    }
    log(`python cancel fail ${orderId} ${msg.trim()}`);
    return "fail";
  }
}

let placeNotBefore = 0;
let placeBackoffMs = 3_000;

function isRateLimit(msg: string): boolean {
  return /too many|rate limit|\b429\b|quota|tier|cooldown|order limit|max orders/i.test(msg);
}

function releaseUnsent(book: Book, action: { side: "buy" | "sell"; price: number }) {
  const factor = book.engine.factor;
  const pending = book.engine.orders.filter(
    (o) => o.id.startsWith("pending:") && o.side === action.side && sameRung(o.price, action.price, factor),
  );
  if (pending.length === 0) return;
  const ids = new Set(pending.map((o) => o.id));
  book.engine.orders = book.engine.orders.filter((o) => !ids.has(o.id));
  book.engine.holdIds = book.engine.holdIds.filter((id) => !ids.has(id));
  for (const order of pending) {
    const ticket = book.engine.openHolds.find((t) => t.side === order.side && sameRung(t.price, order.price, factor));
    if (ticket) ticket.triedAt = 0;
    if (order.impulseProbe) book.engine.upProbe = false;
  }
}

function releaseRest(actions: EngineAction[], from: number, book: Book) {
  for (const rest of actions.slice(from)) {
    if (rest.type === "place") releaseUnsent(book, rest);
  }
}

function releaseCancel(book: Book, orderId: string) {
  book.engine.cancelledIds = book.engine.cancelledIds.filter((id) => id !== orderId);
  delete book.engine.cancelSentAt[orderId];
}

async function executeActions(book: Book, actions: EngineAction[]) {
  if (actions.length === 0) return;
  const m = book.market;
  for (const action of actions) {
    if (action.type !== "cancel") continue;
    if (action.orderId.startsWith("pending:")) continue;
    if (book.giveUp.has(action.orderId)) continue;
    let sent = false;
    const clientIdx = book.live?.orders.find((o) => o.id === action.orderId)?.clientOrderIndex;
    const tryIndex = async (orderIndex: string) => {
      await refreshNonce(creds);
      const signed = await signCancelOrder(creds, { marketIndex: m.marketId, orderIndex });
      const res = await sendTx({ ...signed, accountIndex: creds.accountIndex, apiKeyIndex: creds.apiKeyIndex });
      log(`${m.symbol} tx cancel ${action.side} ${action.price.toFixed(m.priceDecimals)} ${orderIndex} ${res.hash ?? ""}`);
    };
    try {
      await tryIndex(action.orderId);
      sent = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`${m.symbol} cancel signer ${action.orderId} ${msg.slice(0, 160)} — trying python`);
      await refreshNonce(creds).catch(() => {});
      const result = await cancelViaPython(m.marketId, action.orderId);
      if (result === "ok") {
        log(`${m.symbol} tx cancel ${action.side} ${action.price.toFixed(m.priceDecimals)} ${action.orderId}`);
        sent = true;
      } else if (clientIdx && clientIdx > 0 && String(clientIdx) !== action.orderId) {
        try {
          await tryIndex(String(clientIdx));
          sent = true;
        } catch (err2) {
          const msg2 = err2 instanceof Error ? err2.message : String(err2);
          log(`${m.symbol} cancel client ${clientIdx} failed ${msg2.slice(0, 140)}`);
        }
      } else {
        log(`${m.symbol} cancel failed ${action.orderId} ${result} — next tick`);
      }
    }
    if (!sent) releaseCancel(book, action.orderId);
    await new Promise((r) => setTimeout(r, 300));
  }
  await refreshNonce(creds).catch(() => {});
  for (let i = 0; i < actions.length; i++) {
    const action = actions[i]!;
    if (action.type !== "place") continue;
    if (Date.now() < placeNotBefore) {
      releaseUnsent(book, action);
      continue;
    }
    try {
      const clientOrderIndex = clientSeq++;
      const signed = await signCreateLimit(creds, {
              marketIndex: m.marketId,
              clientOrderIndex,
              baseAmount: Math.round(action.qty * 10 ** m.sizeDecimals),
              price: Math.round(action.price * 10 ** m.priceDecimals),
              isAsk: action.side === "sell",
              reduceOnly: action.reduceOnly,
            });
      const res = await sendTx({ ...signed, accountIndex: creds.accountIndex, apiKeyIndex: creds.apiKeyIndex });
      lastTx = res.hash || lastTx;
      placeBackoffMs = 3_000;
      if (!book.owned.clients.some((x) => x.n === clientOrderIndex)) {
        book.owned.clients.push({ n: clientOrderIndex, at: nowMs() });
      }
      saveOwned();
      log(`${m.symbol} tx limit ${action.side} ${action.price.toFixed(m.priceDecimals)} × ${action.qty} ${res.hash ?? ""}`);
      await new Promise((r) => setTimeout(r, 300));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lastError = msg;
      releaseUnsent(book, action);
      releaseRest(actions, i + 1, book);
      if (/invalid nonce/i.test(msg)) {
        await refreshNonce(creds).catch(() => {});
        dropSigner(creds);
        log(`${m.symbol} nonce reset — unsent orders retry next tick`);
        break;
      }
      const wait = isRateLimit(msg) ? placeBackoffMs : 3_000;
      placeNotBefore = Date.now() + wait;
      if (isRateLimit(msg)) placeBackoffMs = Math.min(wait * 2, 20_000);
      log(`${m.symbol} tx not sent (${msg.slice(0, 140)}) — paused ${Math.round(wait / 1000)}s, will replace`);
      break;
    }
  }
}

function drainAndSend() {
  if (busy) return;
  const jobs = books
    .map((b) => ({ book: b, actions: b.engine.actions.slice() }))
    .filter((j) => j.actions.length);
  if (!jobs.length) return;
  for (const j of jobs) j.book.engine.actions = [];
  busy = true;
  wantOrderPoll = true;
  (async () => {
    for (const j of jobs) await executeActions(j.book, j.actions);
    wantOrderPoll = true;
  })()
    .catch(async (err) => {
      lastError = err instanceof Error ? err.message : String(err);
      log(`tx error ${lastError}`);
      if (/invalid nonce/i.test(lastError)) {
        await refreshNonce(creds).catch(() => {});
        dropSigner(creds);
      }
    })
    .finally(() => {
      busy = false;
    });
}

async function pullMark(book: Book): Promise<void> {
  try {
    const mark = await fetchMark(book.market.marketId);
    if (mark > 0) {
      book.mark = mark;
      book.markAt = Date.now();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes("cooldown")) log(`${book.market.symbol} mark skip ${message}`);
  }
}

async function pullLive(book: Book): Promise<void> {
  try {
    await refreshLive(book);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes("cooldown")) log(`${book.market.symbol} account skip ${message}`);
  }
}

async function tick() {
  if (stopped) return;
  if (busy) {
    timer = setTimeout(tick, 250);
    return;
  }
  const now = Date.now();
  try {
    const poll = restReady() && (wantOrderPoll || now - lastAccount > 15_000);
    for (const book of books) {
      await pullMark(book);
      if (poll) await pullLive(book);
    }
    if (poll) {
      wantOrderPoll = false;
      applySharedMargin();
      lastAccount = now;
      lastError = null;
    }
    notePortfolioUsed();
    for (const book of books) {
      const markAge = book.markAt > 0 ? now - book.markAt : Number.POSITIVE_INFINITY;
      if (!(book.mark > 0) || markAge > 60_000) continue;
      if (WANT_ARM && !book.engine.config.armed) setArmed(book.engine, true);
      step(book.engine, {
        now,
        mark: book.mark,
        live: book.live,
      });
        if (book.engine.lastFillPrice || book.engine.highestLvl || book.engine.holdIds.length || book.engine.campaignOrigin || book.engine.openHolds.length || book.engine.positionTracked || book.engine.lastBunchPrice || book.engine.legGridFill) saveSettings(book);
    }
    for (const book of books) flushBlotter(book);
    flushOrderLog();
    drainAndSend();
    if (now - lastBeat > 20_000) {
      lastBeat = now;
      for (const book of books) {
        const m = book.market;
        const working = book.engine.orders
          .filter((o) => !o.id.startsWith("pending:"))
          .map((o) => `${o.side} ${o.price.toFixed(m.priceDecimals)}`)
          .join(" · ");
        const lf = book.engine.lastFillPrice;
        const age = book.markAt > 0 ? Math.round((now - book.markAt) / 1000) : -1;
        const cap = buyCapUsd(book.engine);
        const used = buyUsedUsd(book.engine);
        const clock = stallClockText(book.engine, now);
        const pack = plusStatus(book.engine);
        log(
          `${m.symbol} watch mark ${book.mark.toFixed(m.priceDecimals)} age ${age}s impulse ${book.engine.impulse} Δ ${book.engine.impulseDeltaPct.toFixed(2)}% ${clock} sleeve ${used.toFixed(0)}/${cap.toFixed(0)} total ${totalUsedUsd(book.engine).toFixed(0)}/${totalCapUsd(book.engine).toFixed(0)} pack ${pack} buys ${book.engine.buyTickets.toFixed(1)} bunches ${book.engine.bunchTickets.toFixed(1)} lastFill ${lf ? lf.toFixed(m.priceDecimals) : "none"} working ${working || "none"}`,
        );
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    lastError = message;
    if (!message.includes("cooldown")) log(`feed error ${message}`);
  }
  const wait = Math.min(...books.map((b) => b.engine.cycleMs));
  timer = setTimeout(tick, Math.max(wait, 250));
}

function csvCell(value: string | number | boolean | null): string {
  const s = value == null ? "" : String(value);
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

const ORDER_HEADER = [
  "id",
  "symbol",
  "placed_at",
  "side",
  "price",
  "qty",
  "notional",
  "reduce_only",
  "why",
  "impulse",
  "impulse_pct",
  "impulse_pct_at_place",
  "mark",
  "status",
  "closed_at",
  "close_px",
  "pnl",
  "exchange_id",
];

function orderCells(ev: OrderEvent): string[] {
  const pct = Number(ev.impulsePct);
  const atPlace = Number(ev.impulsePctAtPlace);
  const notional = Number(ev.notional);
  const pnl = ev.pnl == null ? NaN : Number(ev.pnl);
  const placedMs = new Date(ev.placedAt).getTime();
  const closedMs = ev.closedAt ? new Date(ev.closedAt).getTime() : NaN;
  return [
    ev.id,
    ev.symbol,
    Number.isFinite(placedMs) ? new Date(placedMs).toISOString() : "",
    ev.side,
    String(ev.price),
    String(ev.qty),
    Number.isFinite(notional) ? notional.toFixed(2) : "",
    ev.reduceOnly ? "1" : "0",
    ev.why ?? "",
    ev.impulse ?? "none",
    Number.isFinite(pct) ? pct.toFixed(3) : "0.000",
    Number.isFinite(atPlace) ? atPlace.toFixed(3) : "0.000",
    ev.mark == null ? "" : String(ev.mark),
    ev.status ?? "",
    Number.isFinite(closedMs) ? new Date(closedMs).toISOString() : "",
    ev.closePx == null ? "" : String(ev.closePx),
    Number.isFinite(pnl) ? pnl.toFixed(2) : "",
    ev.exchangeId ?? "",
  ];
}

/** One row per order. symbol|id|time so a restart cannot overwrite another book. */
function historyKey(symbol: string, id: string, placedAt: number | string): string {
  const ms = new Date(placedAt).getTime();
  const placed = Number.isFinite(ms) ? new Date(ms).toISOString() : String(placedAt);
  return `${symbol}|${id}|${placed}`;
}

const orderRows = new Map<string, string[]>();

function writeOrderCsv() {
  trimOrderRows();
  mkdirSync(path.dirname(ORDER_CSV_PATH), { recursive: true });
  const body = [ORDER_HEADER.join(","), ...[...orderRows.values()].map((cells) => cells.map(csvCell).join(","))].join("\n") + "\n";
  const tmp = `${ORDER_CSV_PATH}.tmp`;
  writeFileSync(tmp, body);
  renameSync(tmp, ORDER_CSV_PATH);
  keepTail(ORDER_CSV_PATH, ORDER_HEADER.join(","));
}

const FILL_HEADER = ["time", "symbol", "side", "price", "size", "usd", "role", "pnl", "order_id", "fill_count", "position_before", "impulse", "impulse_pct", "impulse_pct_at_place", "why"];

function appendSavedFill(ev: OrderEvent) {
  if (ev.event !== "filled") return;
  mkdirSync(path.dirname(FILL_JSONL_PATH), { recursive: true });
  const time = new Date(ev.closedAt ?? ev.placedAt).toISOString();
  const row = {
    time,
    symbol: ev.symbol,
    side: ev.side,
    price: ev.closePx ?? ev.price,
    size: ev.qty,
    usd: ev.notional,
    role: "bot",
    pnl: ev.pnl,
    order_id: ev.exchangeId || ev.id,
    fill_count: 1,
    position_before: "",
    impulse: ev.impulse,
    impulse_pct: ev.impulsePct,
    impulse_pct_at_place: ev.impulsePctAtPlace,
    why: ev.why,
    source: "bot",
  };
  appendFileSync(FILL_JSONL_PATH, JSON.stringify(row) + "\n");
  keepTail(FILL_JSONL_PATH);
  if (!existsSync(FILL_CSV_PATH)) writeFileSync(FILL_CSV_PATH, FILL_HEADER.join(",") + "\n");
  const cells = [
    time,
    ev.symbol,
    ev.side,
    String(ev.closePx ?? ev.price),
    String(ev.qty),
    Number(ev.notional).toFixed(2),
    "bot",
    ev.pnl == null ? "" : Number(ev.pnl).toFixed(2),
    ev.exchangeId || ev.id,
    "1",
    "",
    ev.impulse,
    Number(ev.impulsePct).toFixed(3),
    Number(ev.impulsePctAtPlace).toFixed(3),
    ev.why,
  ];
  appendFileSync(FILL_CSV_PATH, cells.map(csvCell).join(",") + "\n");
  keepTail(FILL_CSV_PATH, FILL_HEADER.join(","));
}

function applyHistoryEvent(ev: OrderEvent): boolean {
  if (!ev?.id || !ev.symbol) return false;
  const key = historyKey(ev.symbol, ev.id, ev.placedAt);
  if (ev.event === "drop") {
    orderRows.delete(key);
    return true;
  }
  orderRows.set(key, orderCells(ev));
  return true;
}

function loadCsvRows(): number {
  if (!existsSync(ORDER_CSV_PATH)) return 0;
  const lines = readFileSync(ORDER_CSV_PATH, "utf8").split(/\r?\n/).filter((l) => l.trim());
  let n = 0;
  for (const line of lines.slice(1)) {
    const cells = splitCsv(line);
    if (!cells[0]) continue;
    const key = cells[1] && cells[2] ? historyKey(cells[1], cells[0], cells[2]) : cells[0];
    orderRows.set(key, cells);
    n++;
  }
  return n;
}

function replayJsonl(): number {
  if (!existsSync(ORDER_JSONL_PATH)) return 0;
  const text = readFileSync(ORDER_JSONL_PATH, "utf8");
  let events = 0;
  for (const line of text.split(/\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      if (applyHistoryEvent(JSON.parse(trimmed) as OrderEvent)) events++;
    } catch {
      continue;
    }
  }
  return events;
}

function loadOrderCsv() {
  keepTail(ORDER_JSONL_PATH);
  keepTail(ORDER_CSV_PATH, ORDER_HEADER.join(","));
  keepTail(FILL_JSONL_PATH);
  keepTail(FILL_CSV_PATH, FILL_HEADER.join(","));
  orderRows.clear();
  const fromCsv = loadCsvRows();
  const events = replayJsonl();
  if (orderRows.size) writeOrderCsv();
  log(`order history ${orderRows.size} orders (csv ${fromCsv}, events ${events})`);
}

function recordFromCells(cells: string[]): OrderRecord | null {
  const id = cells[0] ?? "";
  const symbol = cells[1] ?? "";
  const side = cells[3];
  if (!id || !symbol || (side !== "buy" && side !== "sell")) return null;
  const placedAt = new Date(cells[2] ?? "").getTime();
  if (!Number.isFinite(placedAt)) return null;
  const status = cells[13];
  if (status !== "open" && status !== "filled" && status !== "canceled") return null;
  const impulse = cells[9] === "buy" || cells[9] === "sell" ? cells[9] : "none";
  const closedMs = cells[14] ? new Date(cells[14]).getTime() : NaN;
  const closePx = cells[15] === "" || cells[15] == null ? null : Number(cells[15]);
  const pnl = cells[16] === "" || cells[16] == null ? null : Number(cells[16]);
  return {
    id,
    exchangeId: cells[17] || id,
    symbol,
    side,
    price: Number(cells[4]) || 0,
    qty: Number(cells[5]) || 0,
    notional: Number(cells[6]) || 0,
    reduceOnly: cells[7] === "1",
    why: cells[8] ?? "",
    impulse,
    impulsePct: Number(cells[10]) || 0,
    impulsePctAtPlace: Number(cells[11]) || 0,
    placedAt,
    mark: Number(cells[12]) || 0,
    status,
    closedAt: Number.isFinite(closedMs) ? closedMs : null,
    closePx: closePx != null && Number.isFinite(closePx) ? closePx : null,
    pnl: pnl != null && Number.isFinite(pnl) ? pnl : null,
  };
}

function recordsFor(symbol: string): OrderRecord[] {
  const out: OrderRecord[] = [];
  for (const cells of orderRows.values()) {
    if (cells[1] !== symbol) continue;
    const rec = recordFromCells(cells);
    if (rec) out.push(rec);
  }
  return out;
}

function splitCsv(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (q) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  return out;
}

/** Past 40MB, drop oldest closed orders until the new rows fit. Open orders stay. */
function trimOrderRows() {
  const header = ORDER_HEADER.join(",").length + 1;
  const sized: { key: string; n: number; placed: string; open: boolean }[] = [];
  let total = header;
  for (const [key, cells] of orderRows) {
    const n = cells.reduce((sum, cell) => sum + cell.length + 1, 1);
    sized.push({ key, n, placed: cells[2] ?? "", open: cells[13] === "open" });
    total += n;
  }
  if (total <= SEND_MAX_BYTES) return;
  sized.sort((a, b) => (a.placed < b.placed ? -1 : a.placed > b.placed ? 1 : 0));
  const room = SEND_MAX_BYTES - SEND_DROP_BYTES;
  for (const row of sized) {
    if (total <= room) break;
    if (row.open) continue;
    orderRows.delete(row.key);
    total -= row.n;
  }
}

/** Past 40MB, rewrite the file without the oldest lines that no longer fit. */
function keepTail(file: string, header?: string) {
  try {
    if (!existsSync(file)) return;
    const size = statSync(file).size;
    if (size <= SEND_MAX_BYTES) return;
    const drop = Math.min(size - 1, size - SEND_MAX_BYTES + SEND_DROP_BYTES);
    const keep = size - drop;
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(keep);
      const n = readSync(fd, buf, 0, keep, drop);
      let text = buf.subarray(0, n).toString("utf8");
      const nl = text.indexOf("\n");
      if (nl >= 0) text = text.slice(nl + 1);
      if (header && !text.startsWith(header)) text = `${header}\n${text}`;
      if (text && !text.endsWith("\n")) text += "\n";
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, text);
      renameSync(tmp, file);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    log(`cap ${path.basename(file)} ${err instanceof Error ? err.message : String(err)}`);
  }
}

function capBlotterFile() {
  keepTail(BLOT_PATH);
}

function appendBlot(text: string) {
  if (!text) return;
  mkdirSync(path.dirname(BLOT_PATH), { recursive: true });
  appendFileSync(BLOT_PATH, text.endsWith("\n") ? text : `${text}\n`);
  capBlotterFile();
}

function loadBlotter() {
  capBlotterFile();
  if (!existsSync(BLOT_PATH)) return;
  const text = readFileSync(BLOT_PATH, "utf8");
  const by = new Map<string, { ts: number; level: LogLevel; message: string }[]>();
  for (const line of text.split(/\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed) as { symbol?: string; ts?: number; level?: LogLevel; message?: string };
      if (!row.symbol || !row.message || !(row.ts && row.ts > 0)) continue;
      const list = by.get(row.symbol) ?? [];
      list.push({ ts: row.ts, level: row.level ?? "info", message: row.message });
      by.set(row.symbol, list);
    } catch {
      continue;
    }
  }
  for (const book of books) {
    const rows = (by.get(book.market.symbol) ?? []).slice(-400);
    if (!rows.length) continue;
    book.engine.logs = rows.map((row) => ({ ts: row.ts, level: row.level, message: row.message }));
    const last = rows[rows.length - 1]!;
    book.blotKey = `${last.ts}|${last.message}`;
  }
}

function flushBlotter(book: Book) {
  const logs = book.engine.logs;
  if (!logs.length) return;
  let start = book.blotKey ? -1 : 0;
  if (book.blotKey) {
    for (let i = logs.length - 1; i >= 0; i--) {
      const line = logs[i]!;
      if (`${line.ts}|${line.message}` === book.blotKey) {
        start = i + 1;
        break;
      }
    }
  }
  if (start < 0) {
    const last = logs[logs.length - 1]!;
    book.blotKey = `${last.ts}|${last.message}`;
    return;
  }
  if (start >= logs.length) return;
  const fresh = logs.slice(start);
  appendBlot(
    fresh
      .map((line) =>
        JSON.stringify({
          kind: "logic",
          symbol: book.market.symbol,
          ts: line.ts,
          time: new Date(line.ts).toISOString(),
          level: line.level,
          message: line.message,
        }),
      )
      .join("\n"),
  );
  const last = fresh[fresh.length - 1]!;
  book.blotKey = `${last.ts}|${last.message}`;
}

function flushOrderLog() {
  const fresh: OrderEvent[] = [];
  for (const book of books) {
    if (!book.engine.orderEvents.length) continue;
    fresh.push(...book.engine.orderEvents);
    book.engine.orderEvents = [];
  }
  if (!fresh.length) return;
  mkdirSync(path.dirname(ORDER_CSV_PATH), { recursive: true });
  const kept: OrderEvent[] = [];
  for (const ev of fresh) {
    if (ev.event === "drop") {
      orderRows.delete(historyKey(ev.symbol, ev.id, ev.placedAt));
      continue;
    }
    kept.push(ev);
    orderRows.set(historyKey(ev.symbol, ev.id, ev.placedAt), orderCells(ev));
    appendSavedFill(ev);
    if (ev.event === "place" || ev.event === "filled" || ev.event === "canceled") {
      log(
        `${ev.symbol} order ${ev.event} ${ev.side} ${ev.price} × ${ev.qty} impulse ${ev.impulse} ${(Number(ev.impulsePct) || 0).toFixed(3)}% ${ev.status} ${ev.why}`,
      );
    }
  }
  if (fresh.length) {
    appendFileSync(
      ORDER_JSONL_PATH,
      fresh
        .map((ev) =>
          ev.event === "drop"
            ? JSON.stringify({
                event: "drop",
                id: ev.id,
                symbol: ev.symbol,
                placedAt: new Date(ev.placedAt).toISOString(),
              })
            : JSON.stringify({ event: ev.event, ...ev, placedAt: new Date(ev.placedAt).toISOString() }),
        )
        .join("\n") + "\n",
    );
    keepTail(ORDER_JSONL_PATH);
    appendBlot(
      fresh
        .map((ev) =>
          JSON.stringify(
            ev.event === "drop"
              ? {
                  kind: "order",
                  event: "drop",
                  id: ev.id,
                  symbol: ev.symbol,
                  placedAt: new Date(ev.placedAt).toISOString(),
                }
              : { kind: "order", event: ev.event, ...ev, placedAt: new Date(ev.placedAt).toISOString() },
          ),
        )
        .join("\n"),
    );
  }
  if (kept.length || fresh.some((ev) => ev.event === "drop")) writeOrderCsv();
}

function status() {
  return {
    accountIndex: creds.accountIndex,
    error: lastError,
    lastTx,
    books: books.map((b) => {
      const snap = snapshotPublic(b.engine);
      const { markHistory: _marks, hourlyCandles: _candles, ...card } = snap;
      return {
        ...card,
        orders: snap.orders.slice(0, 25),
        logs: snap.logs.slice(-25),
        orderLog: [...snap.orderLog].sort((a, c) => a.placedAt - c.placedAt).slice(-25),
      };
    }),
  };
}

function htmlPage(): string {
  const titles = books.map((b) => `${b.market.symbol} ${b.market.prefer}`).join(" + ");
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${titles}</title>
<style>
body{font:14px/1.45 ui-sans-serif,system-ui;background:#08090b;color:#ecece8;margin:20px}
.muted{color:#8b8e93} .ok{color:#3f9a78} .warn{color:#c4a35a} .bad{color:#c45c4a}
ul{padding-left:1.1rem} code{font-family:ui-monospace,Menlo,monospace}
button{background:#1b1d22;color:#ecece8;border:1px solid #2e323a;padding:.35rem .7rem;margin-right:.4rem;cursor:pointer}
.grid{display:grid;gap:1.2rem;grid-template-columns:repeat(auto-fit,minmax(320px,1fr))}
.card{background:#101216;border:1px solid #2e323a;padding:1rem 1.1rem}
input{width:6rem;margin:0 .4rem;background:#1b1d22;color:#ecece8;border:1px solid #2e323a;padding:.3rem}
table{width:100%;border-collapse:collapse;font-size:12px}
td,th{text-align:left;padding:2px 4px;border-bottom:1px solid #2e323a;white-space:nowrap}
a{color:#9db7d5}
</style></head><body>
<h1>grid desk <span id="acct" class="muted"></span></h1>
<p class="muted"><a href="/orders.csv">orders.csv</a> — past 40MB only the oldest rows are dropped. <a href="/orders.jsonl">orders.jsonl</a> — same. <a href="/blotter.jsonl">blotter.jsonl</a> — logic plus orders, send this one. <a href="/fills.jsonl">fills.jsonl</a> — same.</p>
<p id="err" class="bad"></p>
<p id="tx" class="muted"></p>
<div class="grid" id="books"></div>
<script>
function esc(s){return String(s).replace(/[&<>]/g,c=>c==="&"?"&#38;":c==="<"? "&#60;":"&#62;");}
function dur(ms){const s=Math.max(0,Math.floor(Number(ms)/1000));return s>=60?Math.floor(s/60)+"m":s+"s";}
function card(s){
  const d = Number(s.priceDecimals)|| (s.prefer==="long"?4:5);
  const q = Number(s.sizeDecimals)|| (s.prefer==="long"?2:1);
  const orders=(s.orders||[]).slice(0,25).map(o=>"<li>"+o.side.toUpperCase()+" "+Number(o.price).toFixed(d)+" × "+Number(o.qty).toFixed(q)+"</li>").join("")||"<li>none</li>";
  const logs=[...(s.logs||[])].slice(-25).reverse().map(l=>"<li><code>"+new Date(l.ts).toISOString().slice(11,19)+"</code> "+esc(l.level)+" "+esc(l.message)+"</li>").join("")||"<li>empty</li>";
  const cap = s.strategy==="accumulate"
    ? " · w <code>"+(100*Number(s.posWeight||0)).toFixed(1)+"%</code>"
      +" · band <code>"+(100*Number(s.bandLow||0)).toFixed(0)+"–"+(100*Number(s.bandHigh||0)).toFixed(0)+"%</code>"
      +(s.underweight?" <span class='warn'>under</span>":"")
      +" · sleeve <code>$"+Number(s.sleeve||0).toFixed(0)+"</code>"
      +" · hi <code>"+(s.highestLvl==null?"n/a":Number(s.highestLvl).toFixed(d))+"</code>"
      +" · low <code>"+(s.lowBuy==null?"n/a":Number(s.lowBuy).toFixed(d))+"</code>"
      +" · buy <code>$"+Number(s.buyUsed).toFixed(0)+"/"+Number(s.buyCap).toFixed(0)+"</code>"
      +" · total <code>$"+Number(s.totalUsed).toFixed(0)+"/"+Number(s.totalCap).toFixed(0)+"</code>"
    : "";
  return '<div class="card" data-sym="'+esc(s.symbol)+'">'
    +"<h2>"+esc(s.symbol)+" "+esc(s.prefer)+" <code>m"+s.marketId+"</code></h2>"
    +"<p>armed <strong class='"+(s.armed?"ok":"warn")+"'>"+s.armed+"</strong>"
    +" · mark <code>"+Number(s.mark).toFixed(d)+"</code>"
    +" · equity <code>$"+Number(s.equity).toFixed(2)+"</code>"
    +" · pos <code>"+Number(s.position.size).toFixed(q)+"</code>"
    +" · rem <code>$"+Number(s.remaining).toFixed(0)+"</code>"
    +" · $/lvl <code>"+Number(s.orderNotional).toFixed(0)+"</code>"+cap+"</p>"
    +"<p>impulse <code>"+esc(s.impulse||"none")+"</code>"
    +" · "+(s.stallExtreme
      ? (s.impulse==="none"?"slowed ":"clock ")+dur(s.stallElapsedMs)+"/"+dur(s.stallLimitMs)+" · extreme <code>"+Number(s.stallExtreme).toFixed(d)+"</code>"
      : "clock off")
    +" · pack <code>"+(s.plusTickets>0?("+"+s.plusTickets+" @ "+Number(s.plusPrice).toFixed(d)+" filled "+Number(s.buyTickets||0).toFixed(1)):esc(s.plusStatus||"off"))+"</code>"
    +" · buys <code>"+Number(s.buyTickets||0).toFixed(1)+"</code>"
    +" · bunches <code>"+Number(s.bunchTickets||0).toFixed(1)+"</code></p>"
    +'<p><button data-cmd="/arm">Arm</button><button data-cmd="/disarm">Disarm</button><button data-cmd="/flatten">Flatten</button></p>'
    +'<p><label>$/lvl <input class="notional" type="number" min="10" max="10000" step="1" value="'+Number(s.orderNotional)+'"></label>'
    +'<button class="setNotional">Set</button></p>'
    +"<h3>Working <span class='muted'>25</span></h3><ul>"+orders+"</ul>"
    +"<h3>Orders <span class='muted'>last 25 — full file above</span></h3><table>"
    +"<tr><th>time</th><th></th><th>px</th><th>impulse %</th><th></th><th>why</th></tr>"
    +([... (s.orderLog||[])].slice(-25).reverse().map(r=>{
        const st = r.status==="filled"?"ok":r.status==="canceled"?"warn":"";
        return "<tr><td><code>"+new Date(r.placedAt).toISOString().slice(11,19)+"</code></td>"
          +"<td>"+esc(r.side)+"</td><td>"+Number(r.price).toFixed(d)+"</td>"
          +"<td>"+(Number(r.impulsePct)||0).toFixed(2)+(r.impulse&&r.impulse!=="none"?" "+esc(r.impulse):"")+"</td>"
          +"<td class='"+st+"'>"+esc(r.status)+"</td><td class='muted'>"+esc(r.why)+"</td></tr>";
      }).join("")||"<tr><td colspan='6' class='muted'>no orders yet</td></tr>")
    +"</table><h3>Logic <span class='muted'>last 25 — full blotter above</span></h3><ul>"+logs+"</ul></div>";
}
async function refresh(){
  const s = await fetch("/status",{cache:"no-store"}).then(r=>r.json());
  document.getElementById("acct").textContent = "acct "+s.accountIndex;
  document.getElementById("err").textContent = s.error || "";
  document.getElementById("tx").textContent = s.lastTx ? "last tx "+s.lastTx : "";
  const root = document.getElementById("books");
  const focus = document.activeElement && document.activeElement.classList.contains("notional");
  if (!focus) root.innerHTML = (s.books||[]).map(card).join("");
}
document.getElementById("books").addEventListener("click", async (ev)=>{
  const t = ev.target;
  if (!(t instanceof HTMLElement)) return;
  const cardEl = t.closest(".card");
  if (!cardEl) return;
  const sym = cardEl.getAttribute("data-sym");
  if (t.dataset.cmd){
    await fetch(t.dataset.cmd+"?symbol="+encodeURIComponent(sym),{method:"POST"});
    refresh();
  }
  if (t.classList.contains("setNotional")){
    const usd = cardEl.querySelector(".notional").value;
    await fetch("/notional?symbol="+encodeURIComponent(sym)+"&usd="+encodeURIComponent(usd),{method:"POST"});
    refresh();
  }
});
refresh();
setInterval(refresh, 2000);
</script>
</body></html>`;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const symbol = url.searchParams.get("symbol");
  if (req.method === "POST" && (url.pathname === "/arm" || url.pathname === "/disarm" || url.pathname === "/flatten")) {
    const targets = symbol ? [bookOf(symbol)].filter(Boolean) : books;
    if (!targets.length) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unknown symbol" }));
      return;
    }
    for (const b of targets as Book[]) {
      if (url.pathname === "/arm") setArmed(b.engine, true);
      if (url.pathname === "/disarm") setArmed(b.engine, false);
      if (url.pathname === "/flatten") flattenAtMark(b.engine);
      saveSettings(b);
      log(`http ${url.pathname.slice(1)} ${b.market.symbol}`);
    }
    drainAndSend();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (url.pathname === "/notional" && req.method === "POST") {
    const b = bookOf(symbol);
    const usd = parseNotional(url.searchParams.get("usd"));
    if (!b || usd == null) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "symbol + usd 10–10000" }));
      return;
    }
    setOrderNotional(b.engine, usd);
    saveSettings(b);
    drainAndSend();
    log(`http notional ${b.market.symbol} $${b.engine.config.orderNotional}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, symbol: b.market.symbol, orderNotional: b.engine.config.orderNotional }));
    return;
  }
  if (url.pathname === "/blotter.jsonl" && (req.method === "GET" || req.method === "HEAD")) {
    capBlotterFile();
    if (!existsSync(BLOT_PATH)) {
      res.writeHead(404);
      res.end("no blotter yet");
      return;
    }
    const size = statSync(BLOT_PATH).size;
    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "content-disposition": "attachment; filename=blotter.jsonl",
      "content-length": size,
      "cache-control": "no-store",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(BLOT_PATH).pipe(res);
    return;
  }
  if (url.pathname === "/fills.jsonl" && (req.method === "GET" || req.method === "HEAD")) {
    keepTail(FILL_JSONL_PATH);
    if (!existsSync(FILL_JSONL_PATH)) {
      res.writeHead(404);
      res.end("no fills yet");
      return;
    }
    const size = statSync(FILL_JSONL_PATH).size;
    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "content-disposition": "attachment; filename=fills.jsonl",
      "content-length": size,
      "cache-control": "no-store",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(FILL_JSONL_PATH).pipe(res);
    return;
  }
  if (url.pathname === "/orders.jsonl" && (req.method === "GET" || req.method === "HEAD")) {
    keepTail(ORDER_JSONL_PATH);
    if (!existsSync(ORDER_JSONL_PATH)) {
      res.writeHead(404);
      res.end("no order history yet");
      return;
    }
    const size = statSync(ORDER_JSONL_PATH).size;
    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "content-disposition": "attachment; filename=orders.jsonl",
      "content-length": size,
      "cache-control": "no-store",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(ORDER_JSONL_PATH).pipe(res);
    return;
  }
  if (url.pathname === "/orders.csv" && (req.method === "GET" || req.method === "HEAD")) {
    flushOrderLog();
    keepTail(ORDER_CSV_PATH, ORDER_HEADER.join(","));
    if (!existsSync(ORDER_CSV_PATH)) {
      res.writeHead(200, { "content-type": "text/csv; charset=utf-8" });
      res.end(ORDER_HEADER.join(",") + "\n");
      return;
    }
    const size = statSync(ORDER_CSV_PATH).size;
    res.writeHead(200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": "attachment; filename=orders.csv",
      "content-length": size,
      "cache-control": "no-store",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(ORDER_CSV_PATH).pipe(res);
    return;
  }
  if (url.pathname === "/status") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(status()));
    return;
  }
  if (url.pathname === "/" && (req.method === "GET" || req.method === "HEAD")) {
    const body = htmlPage();
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(body);
    return;
  }
  res.writeHead(404);
  res.end("not found");
});

async function main() {
  log(
    `bot start acct ${creds.accountIndex} key ${creds.apiKeyIndex} markets=${books.map((b) => b.market.symbol).join(",")} arm_on_start=${WANT_ARM} env=${envFile ?? "process-env"} build=clock-on-cards`,
  );
  loadOrderCsv();
  for (const b of books) {
    const n = restoreOrderLog(b.engine, recordsFor(b.market.symbol));
    const open = b.engine.orderLog.filter((r) => r.status === "open").length;
    log(`${b.market.symbol} order book restored ${n} rows, ${open} still open`);
    if (b.engine.positionTracked) {
      log(`${b.market.symbol} position baseline ${b.engine.position.size} @ ${b.engine.position.entry}`);
    }
    if (b.engine.lastFillPrice) {
      log(`${b.market.symbol} lastFill restored ${b.engine.lastFillPrice}  $/lvl ${b.engine.config.orderNotional}`);
    } else {
      log(`${b.market.symbol} lastFill unknown — will infer from bot tickets or wait for a fill`);
    }
    if (b.engine.highestLvl) log(`${b.market.symbol} highest_lvl ${b.engine.highestLvl}`);
  }
  if (!existsSync(path.resolve(".venv/bin/python"))) {
    log("cancel signer: no .venv — leftovers cannot cancel until: sudo apt-get install -y python3-venv && python3 -m venv .venv && .venv/bin/pip install git+https://github.com/elliottech/lighter-python.git");
  } else {
    log("cancel signer: .venv/bin/python");
  }
  server.listen(PORT, HOST, () => log(`status http://${HOST}:${PORT}/`));
  for (;;) {
    if (stopped) return;
    try {
      let ready = 0;
      for (const book of books) {
        await pullLive(book);
        await pullMark(book);
        if (book.mark > 0 && book.live) ready += 1;
      }
      if (ready === 0) throw new Error("no book has a mark and an account yet");
      applySharedMargin();
      notePortfolioUsed();
      for (const book of books) {
        if (!(book.mark > 0) || !book.live) {
          log(`${book.market.symbol} waiting for mark/account — other books still step`);
          continue;
        }
        step(book.engine, {
          now: Date.now(),
          mark: book.mark,
          live: book.live,
        });
        log(
          `${book.market.symbol} live equity $${book.engine.accountEquity?.toFixed(2)} pos ${book.engine.position.size} mark ${book.mark} remaining $${remainingCapacity(book.engine).toFixed(0)} foreignMargin $${book.engine.foreignMargin.toFixed(2)}`,
        );
        if (WANT_ARM) setArmed(book.engine, true);
        const savedArmed = saved.markets?.[book.market.symbol]?.armed;
        const openRows = book.engine.orderLog.some((r) => r.status === "open" && r.symbol === book.market.symbol);
        const crowded = (["buy", "sell"] as const).some(
          (side) => book.engine.orders.filter((o) => o.mine !== false && o.side === side && !o.id.startsWith("pending:")).length > 1,
        );
        if ((WANT_ARM || savedArmed === true || (savedArmed !== false && (openRows || crowded))) && !book.engine.config.armed) {
          setArmed(book.engine, true);
        }
        saveSettings(book);
        if (book.engine.lastFillPrice || book.engine.highestLvl || book.engine.holdIds.length || book.engine.campaignOrigin || book.engine.openHolds.length || book.engine.positionTracked || book.engine.lastBunchPrice || book.engine.legGridFill) saveSettings(book);
        for (const l of book.engine.logs.slice(-8)) {
          if (
            l.level === "gate" ||
            l.level === "place" ||
            l.level === "impulse" ||
            l.level === "clean" ||
            l.message.includes("lastFill") ||
            l.message.includes("armed") ||
            l.message.includes("±1") ||
            l.message.includes("bunch") ||
            l.message.includes("cool")
          ) {
            log(`${book.market.symbol} ${l.message}`);
          }
        }
        flushBlotter(book);
      }
      lastAccount = Date.now();
      flushOrderLog();
      drainAndSend();
      timer = setTimeout(tick, 80);
      return;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      const wait = Math.max(4_000, restBlockedFor() + 200);
      if (!lastError.includes("cooldown")) log(`startup retry ${lastError}`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

function shutdown() {
  if (stopped) return;
  stopped = true;
  if (timer) clearTimeout(timer);
  server.close();
  log("stopped — working orders left on Lighter (disarm first to cancel)");
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
