import path from "node:path";
import { fetchNextNonce } from "./rest.ts";
import { SignerClient } from "@specialjp/lighter-sdk";
import { LIGHTER_REST } from "../src/lib/grid/constants.ts";

export type LighterCreds = {
  accountIndex: number;
  apiKeyIndex: number;
  privateKey: string;
};

export type SignedTx = {
  txType: number;
  txInfo: string;
};

type TxApi = {
  sendTx: (...args: unknown[]) => Promise<unknown>;
  sendTxWithIndices: (...args: unknown[]) => Promise<unknown>;
};

const wasmDir = path.join(process.cwd(), "node_modules/@specialjp/lighter-sdk/wasm");

function wasmConfig() {
  return {
    wasmPath: path.join(wasmDir, "lighter-signer.wasm"),
    wasmExecPath: path.join(wasmDir, "wasm_exec.js"),
  };
}

const cache = new Map<string, SignerClient>();

async function getClient(creds: LighterCreds): Promise<SignerClient> {
  const key = `${creds.accountIndex}:${creds.apiKeyIndex}:${creds.privateKey.slice(0, 8)}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const client = new SignerClient({
    url: LIGHTER_REST,
    privateKey: creds.privateKey.replace(/^0x/, ""),
    accountIndex: creds.accountIndex,
    apiKeyIndex: creds.apiKeyIndex,
    wasmConfig: wasmConfig(),
  });
  await client.initialize();
  await client.ensureWasmClient();
  cache.set(key, client);
  return client;
}

async function captureSign(client: SignerClient, run: () => Promise<unknown>): Promise<SignedTx> {
  const api = (client as unknown as { transactionApi: TxApi }).transactionApi;
  let captured: SignedTx | null = null;
  const origIdx = api.sendTxWithIndices;
  const orig = api.sendTx;
  const stub = async (txType: unknown, txInfo: unknown) => {
    captured = { txType: Number(txType), txInfo: String(txInfo) };
    return { code: 200, hash: "signed-only" };
  };
  api.sendTxWithIndices = stub;
  api.sendTx = stub;
  try {
    const result = await run();
    if (!captured) {
      const err = Array.isArray(result) ? result[2] : null;
      throw new Error(typeof err === "string" && err ? err : "WASM sign produced no tx");
    }
    return captured;
  } finally {
    api.sendTxWithIndices = origIdx;
    api.sendTx = orig;
  }
}

export function dropSigner(creds: LighterCreds) {
  const key = `${creds.accountIndex}:${creds.apiKeyIndex}:${creds.privateKey.slice(0, 8)}`;
  cache.delete(key);
}

export async function createAuthToken(creds: LighterCreds): Promise<string> {
  const client = await getClient(creds);
  const token = await client.createAuthTokenWithExpiry(60 * 60);
  if (!token) throw new Error("Failed to create Lighter auth token");
  return token;
}

export async function signCreateLimit(
  creds: LighterCreds,
  params: {
    marketIndex: number;
    clientOrderIndex: number;
    baseAmount: number;
    price: number;
    isAsk: boolean;
    reduceOnly?: boolean;
  },
): Promise<SignedTx> {
  const client = await getClient(creds);
  return captureSign(client, () =>
    client.createOrder({
      marketIndex: params.marketIndex,
      clientOrderIndex: params.clientOrderIndex,
      baseAmount: params.baseAmount,
      price: params.price,
      isAsk: params.isAsk,
      orderType: SignerClient.ORDER_TYPE_LIMIT,
      timeInForce: SignerClient.ORDER_TIME_IN_FORCE_GOOD_TILL_TIME,
      reduceOnly: Boolean(params.reduceOnly),
      triggerPrice: SignerClient.NIL_TRIGGER_PRICE,
      orderExpiry: SignerClient.DEFAULT_28_DAY_ORDER_EXPIRY,
    }),
  );
}

export async function signCreateMarket(
  creds: LighterCreds,
  params: {
    marketIndex: number;
    clientOrderIndex: number;
    baseAmount: number;
    avgExecutionPrice: number;
    isAsk: boolean;
    reduceOnly?: boolean;
  },
): Promise<SignedTx> {
  const client = await getClient(creds);
  return captureSign(client, () =>
    client.createMarketOrder({
      marketIndex: params.marketIndex,
      clientOrderIndex: params.clientOrderIndex,
      baseAmount: params.baseAmount,
      avgExecutionPrice: params.avgExecutionPrice,
      isAsk: params.isAsk,
      reduceOnly: Boolean(params.reduceOnly),
    }),
  );
}

export async function refreshNonce(creds: LighterCreds): Promise<void> {
  const client = await getClient(creds);
  const c = client as unknown as {
    hardRefreshNonce?: () => Promise<void>;
    acknowledgeFailure?: () => void;
    nonceCache?: { clearAllCache?: () => void };
  };
  // The cache that actually signs is nonceCache, not the unused nonceManager.
  // A failed cancel must not leave that cache one nonce ahead of the exchange.
  c.nonceCache?.clearAllCache?.();
  c.acknowledgeFailure?.();
  if (c.hardRefreshNonce) await c.hardRefreshNonce();
}

function txOrderIndex(txInfo: string): string | null {
  const matched = /"(?:Index|OrderIndex|order_index|index)"\s*:\s*"?(-?\d+)"?/.exec(txInfo);
  return matched ? matched[1] : null;
}

export async function signCancelOrder(
  creds: LighterCreds,
  params: { marketIndex: number; orderIndex: string | number },
): Promise<SignedTx> {
  const client = await getClient(creds);
  const raw = String(params.orderIndex);
  if (!/^-?\d+$/.test(raw)) throw new Error(`bad order index ${params.orderIndex}`);
  const orderIndex = Number(raw);
  // Above 2^53 a JS number is the wrong integer. Python gets the original string.
  if (!Number.isSafeInteger(orderIndex)) throw new Error(`order index ${raw} does not fit a safe integer`);
  await refreshNonce(creds);
  const signed = await captureSign(client, () => client.cancelOrder({ marketIndex: params.marketIndex, orderIndex }));
  const got = txOrderIndex(signed.txInfo);
  // A missing echo is still a signed cancel. Only refuse a different index.
  if (got != null && got !== raw && Number(got) !== orderIndex) {
    throw new Error(`cancel signed index ${got} but order is ${raw}`);
  }
  return signed;
}

export async function signCancelAllAccount(creds: LighterCreds): Promise<SignedTx> {
  await getClient(creds);
  const nonce = await fetchNextNonce(creds.accountIndex, creds.apiKeyIndex);
  const fn = (globalThis as unknown as {
    SignCancelAllOrders?: (
      tif: number,
      time: number,
      nonce: number,
      apiKeyIndex: number,
      accountIndex: number,
    ) => { error?: string; txType?: number; txInfo?: string };
  }).SignCancelAllOrders;
  if (typeof fn !== "function") throw new Error("SignCancelAllOrders WASM missing");
  const result = fn(0, 0, nonce, creds.apiKeyIndex, creds.accountIndex);
  if (result?.error) throw new Error(result.error);
  if (!result?.txInfo) throw new Error("WASM cancel-all produced no tx");
  return { txType: Number(result.txType) || 16, txInfo: String(result.txInfo) };
}

export async function signCancelAll(creds: LighterCreds): Promise<SignedTx> {
  const client = await getClient(creds);
  return captureSign(client, () => client.cancelAllOrders(SignerClient.CANCEL_ALL_TIF_IMMEDIATE, Date.now()));
}
