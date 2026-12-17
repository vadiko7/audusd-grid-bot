import { useMemo, useState } from "react";
import {
  Activity,
  ArrowDownRight,
  ArrowUpRight,
  Circle,
  Pause,
  Play,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { MARKET_ID, MAX_LEVERAGE, SYMBOL } from "@/lib/grid/constants";
import { fmtPct, fmtPrice, fmtQty, fmtSignedUsd, fmtUsd } from "@/lib/grid/format";
import { downLevel, upLevel } from "@/lib/grid/math";
import type { PublicSnapshot } from "@/lib/grid/engine";
import { cn } from "@/lib/utils";
import { useEngineRunner, type RunnerSeed } from "./use-engine-runner";

function fmtDur(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s >= 60) return `${Math.floor(s / 60)}m`;
  return `${s}s`;
}

function regimeTone(regime: PublicSnapshot["regime"]) {
  if (regime === "extreme") return "warn" as const;
  if (regime === "high") return "warn" as const;
  if (regime === "low") return "neutral" as const;
  return "ok" as const;
}

function feedLabel(feed: string) {
  if (feed === "live") return "Lighter live";
  if (feed === "error") return "Feed error";
  return "Connecting";
}

function Lamp({
  ok,
  warn,
  label,
  detail,
}: {
  ok: boolean;
  warn?: boolean;
  label: string;
  detail: string;
}) {
  return (
    <div className="flex items-start gap-2.5 rounded-md border border-border bg-raised px-3 py-2.5">
      <Circle
        className={cn(
          "mt-0.5 size-2.5 shrink-0 fill-current",
          warn ? "text-warn" : ok ? "text-long" : "text-short",
        )}
        strokeWidth={0}
      />
      <div className="min-w-0">
        <div className="text-xs font-medium uppercase tracking-wider text-muted">{label}</div>
        <div className="truncate font-mono text-xs tabular-nums text-fg">{detail}</div>
      </div>
    </div>
  );
}

function Sparkline({
  history,
  buy,
  sell,
}: {
  history: { t: number; p: number }[];
  buy: number;
  sell: number;
}) {
  const w = 640;
  const h = 160;
  const pts = history.slice(-180);
  if (pts.length < 2) {
    return <div className="flex h-40 items-center text-sm text-muted">Waiting for mark tape…</div>;
  }
  const prices = pts.map((p) => p.p);
  if (buy) prices.push(buy);
  if (sell) prices.push(sell);
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const span = max - min || 0.0001;
  const pad = span * 0.12;
  const lo = min - pad;
  const hi = max + pad;
  const range = hi - lo;
  const x = (i: number) => (pts.length <= 1 ? w / 2 : (i / (pts.length - 1)) * w);
  const y = (p: number) => h - ((p - lo) / range) * h;
  const d = pts.map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(p.p).toFixed(1)}`).join(" ");
  const last = pts.at(-1)?.p;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="h-40 w-full" aria-hidden="true">
      {sell > 0 && (
        <line
          x1={0}
          x2={w}
          y1={y(sell)}
          y2={y(sell)}
          className="stroke-short"
          strokeWidth="1.25"
          strokeDasharray="4 4"
        />
      )}
      {buy > 0 && (
        <line
          x1={0}
          x2={w}
          y1={y(buy)}
          y2={y(buy)}
          className="stroke-long"
          strokeWidth="1.25"
          strokeDasharray="4 4"
        />
      )}
      {d && <path d={d} fill="none" className="stroke-fg" strokeWidth="1.5" />}
      {last != null && (
        <circle cx={x(pts.length - 1)} cy={y(last)} r="3.2" className="fill-fg" />
      )}
    </svg>
  );
}

function Ladder({ snap }: { snap: PublicSnapshot }) {
  const rows = useMemo(() => {
    if (snap.mark <= 0) return [];
    const out: { n: number; price: number; working?: "buy" | "sell" }[] = [];
    for (let n = 4; n >= -4; n--) {
      if (n === 0) continue;
      const price = n > 0 ? upLevel(snap.mark, snap.factor ** n) : downLevel(snap.mark, snap.factor ** Math.abs(n));
      const working = snap.orders.find((o) => Math.abs(o.price - price) / price < 0.0002);
      out.push({ n, price, working: working?.side });
    }
    return out;
  }, [snap.factor, snap.mark, snap.orders]);

  return (
    <div className="flex h-full flex-col rounded-xl border border-border bg-surface p-4">
      <div className="mb-3 flex items-baseline justify-between">
        <h2 className="text-sm font-medium tracking-tight">Geometric ladder</h2>
        <span className="font-mono text-xs text-muted tabular-nums">f {snap.factor.toFixed(5)}</span>
      </div>
      <div className="flex items-center justify-between border-y border-border py-2.5">
        <span className="text-xs uppercase tracking-wider text-muted">Mark</span>
        <span className="font-mono text-sm tabular-nums text-fg">{fmtPrice(snap.mark)}</span>
      </div>
      <ol className="mt-2 flex flex-1 flex-col justify-between font-mono text-sm tabular-nums">
        {rows.map((row) => (
          <li
            key={row.n}
            className={cn(
              "flex items-center justify-between rounded-sm px-1 py-1",
              row.working === "sell" && "bg-short/10 text-short",
              row.working === "buy" && "bg-long/10 text-long",
              !row.working && row.n > 0 && "text-muted",
              !row.working && row.n < 0 && "text-muted",
            )}
          >
            <span className="w-8 text-xs text-subtle">{row.n > 0 ? `+${row.n}` : row.n}</span>
            <span>{fmtPrice(row.price)}</span>
            <span className="w-10 text-right text-xs uppercase tracking-wider">
              {row.working ? row.working : row.n > 0 ? "ask" : "bid"}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function LogBlotter({ snap }: { snap: PublicSnapshot }) {
  const [filter, setFilter] = useState<"all" | "fill" | "gate" | "clean">("all");
  const rows = [...snap.logs].reverse().filter((l) => (filter === "all" ? true : l.level === filter));
  return (
    <section className="flex min-h-52 flex-col rounded-xl border border-border bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <h2 className="text-sm font-medium tracking-tight">Blotter</h2>
        <div className="flex gap-1">
          {(["all", "fill", "gate", "clean"] as const).map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilter(key)}
              className={cn(
                "h-8 rounded-sm px-2.5 text-xs uppercase tracking-wider",
                filter === key ? "bg-raised text-fg" : "text-muted hover:text-fg",
              )}
            >
              {key}
            </button>
          ))}
        </div>
      </div>
      <div className="max-h-64 flex-1 overflow-auto px-4 py-2">
        {rows.length === 0 ? (
          <p className="py-6 text-sm text-muted">No events yet. Load the live account, then arm.</p>
        ) : (
          <ul className="space-y-1">
            {rows.map((row, i) => (
              <li
                key={`${row.ts}-${i}`}
                className="grid grid-cols-[4.5rem_4.5rem_1fr] gap-2 font-mono text-xs tabular-nums"
              >
                <span className="text-subtle">
                  {new Date(row.ts).toLocaleTimeString(undefined, { hour12: false })}
                </span>
                <span
                  className={cn(
                    "uppercase tracking-wider",
                    row.level === "fill" && "text-long",
                    row.level === "place" && "text-fg",
                    row.level === "gate" && "text-warn",
                    row.level === "impulse" && "text-warn",
                    row.level === "clean" && "text-muted",
                    row.level === "regime" && "text-muted",
                    row.level === "warn" && "text-short",
                  )}
                >
                  {row.level}
                </span>
                <span className="truncate text-fg">{row.message}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

export function Desk({ seed }: { seed?: RunnerSeed }) {
  const {
    snap,
    market,
    feed,
    error,
    creds,
    accountLabel,
    connected,
    canTrade,
    connect,
    disconnect,
    arm,
    toggleDynamic,
    flatten,
  } = useEngineRunner(seed);
  const [indexDraft, setIndexDraft] = useState("");
  const [keyIndexDraft, setKeyIndexDraft] = useState("4");
  const [keyDraft, setKeyDraft] = useState("");

  const live = connected && snap.accountSource === "live";
  const pnlClass =
    snap.unrealizedPnl + snap.realizedPnl > 0
      ? "text-long"
      : snap.unrealizedPnl + snap.realizedPnl < 0
        ? "text-short"
        : "text-muted";

  return (
    <div className="min-h-dvh bg-bg text-fg">
      <header className="border-b border-border px-4 py-4 sm:px-6">
        <div className="mx-auto flex max-w-7xl flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <p className="font-mono text-xs uppercase tracking-[0.18em] text-muted">
                Lighter · {SYMBOL}-USDC · {MARKET_ID}
              </p>
              <Badge tone={feed === "error" ? "warn" : "ok"}>{feedLabel(feed)}</Badge>
              <Badge tone={live ? "ok" : "warn"}>{live ? accountLabel || "Account" : "No account"}</Badge>
              <Badge tone="neutral">{MAX_LEVERAGE}× cross</Badge>
            </div>
            <h1 className="mt-1 text-xl font-medium tracking-tight sm:text-2xl">
              Short geometric grid
            </h1>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="danger"
              size="sm"
              onClick={flatten}
              disabled={!canTrade || snap.flat}
              className="min-h-11"
            >
              Flatten
            </Button>
            <Button
              variant={snap.armed ? "danger" : "arm"}
              onClick={() => arm(!snap.armed)}
              disabled={!canTrade || snap.mark <= 0}
              className="min-h-11 min-w-32"
            >
              {snap.armed ? <Pause /> : <Play />}
              {snap.armed ? "Disarm" : "Arm grid"}
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto flex max-w-7xl flex-col gap-4 px-4 py-4 sm:px-6 sm:py-6">
        {error && (
          <div className="rounded-lg border border-short/30 bg-short/10 px-4 py-3 text-sm text-short">
            {error}
          </div>
        )}
        {!live && (
          <div className="rounded-lg border border-warn/30 bg-warn/10 px-4 py-3 text-sm text-warn">
            Load the Lighter account. Equity, position, and working orders come from the live API only — nothing is simulated.
          </div>
        )}

        <section className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border md:grid-cols-4 xl:grid-cols-8">
          <Stat label="Mark" value={fmtPrice(snap.mark)} mono />
          <Stat
            label="Daily"
            value={fmtPct(market?.dailyChangePct ?? 0)}
            tone={(market?.dailyChangePct ?? 0) >= 0 ? "long" : "short"}
            mono
          />
          <Stat label="Equity" value={live ? fmtUsd(snap.equity) : "—"} mono />
          <Stat
            label="PnL"
            value={live ? fmtSignedUsd(snap.unrealizedPnl + snap.realizedPnl) : "—"}
            className={live ? pnlClass : undefined}
            mono
          />
          <Stat
            label="Position"
            value={
              !live
                ? "—"
                : snap.flat
                  ? "Flat"
                  : `${snap.bias === "short" ? "−" : "+"}${fmtQty(Math.abs(snap.position.size))}`
            }
            tone={live ? (snap.bias === "short" ? "short" : snap.bias === "long" ? "long" : undefined) : undefined}
            mono
          />
          <Stat label="Remaining" value={live ? fmtUsd(snap.remaining, 0) : "—"} mono />
          <Stat label="Spacing" value={`${snap.spacingPct.toFixed(2)}%`} mono />
          <Stat label="ATR 1h" value={`${snap.atrPct.toFixed(3)}%`} mono />
        </section>

        <div className="grid gap-4 lg:grid-cols-[minmax(0,16rem)_minmax(0,1fr)_minmax(0,20rem)]">
          <Ladder snap={snap} />

          <section className="flex flex-col gap-4 rounded-xl border border-border bg-surface p-4 sm:p-5">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <div className="text-xs uppercase tracking-wider text-muted">AUDUSD mark</div>
                <div className="mt-1 flex items-baseline gap-3">
                  <span className="font-mono text-4xl font-medium tabular-nums tracking-tight sm:text-5xl">
                    {fmtPrice(snap.mark)}
                  </span>
                  {snap.impulse !== "none" ? (
                    <span className="inline-flex items-center gap-1 text-sm text-warn">
                      {snap.impulse === "buy" ? <ArrowUpRight className="size-4" /> : <ArrowDownRight className="size-4" />}
                      Impulse {snap.impulse} {fmtPct(snap.impulseDeltaPct, 3)}
                    </span>
                  ) : (
                    <span className="text-sm text-muted">Δ {fmtPct(snap.impulseDeltaPct, 3)}</span>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={regimeTone(snap.regime)}>{snap.regime} regime</Badge>
                <Badge tone={snap.elevated ? "warn" : "neutral"}>
                  {snap.elevated ? "250 ms" : "1.5 s"} cycle
                </Badge>
                {snap.pauseNewOpens && <Badge tone="warn">Pause opens</Badge>}
              </div>
            </div>
            <Sparkline history={snap.markHistory} buy={snap.levels.buy} sell={snap.levels.sell} />
            <div className="flex flex-wrap gap-x-5 gap-y-1 font-mono text-xs tabular-nums text-muted">
              <span>
                Sell +1 <span className="text-short">{fmtPrice(snap.levels.sell)}</span>
              </span>
              <span>
                Buy −1 <span className="text-long">{fmtPrice(snap.levels.buy)}</span>
              </span>
              <span>Qty {fmtQty(snap.mark ? snap.orderNotional / snap.mark : 0)} · ${snap.orderNotional}</span>
              <span>OI {market ? Math.round(market.openInterest).toLocaleString() : "—"}</span>
            </div>
            <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
              <Lamp
                ok={live && snap.remaining >= snap.orderNotional}
                label="Capacity"
                detail={
                  !live
                    ? "No account"
                    : snap.remaining >= snap.orderNotional
                      ? `${fmtUsd(snap.remaining, 0)} free`
                      : `Blocked < $${snap.orderNotional}`
                }
              />
              <Lamp
                ok={snap.impulse === "none"}
                warn={snap.impulse !== "none"}
                label="Impulse"
                detail={
                  !snap.stallExtreme
                    ? "Clock off"
                    : snap.impulse === "none"
                      ? `Slowed ${fmtDur(snap.stallElapsedMs)}/${fmtDur(snap.stallLimitMs)} · extreme ${fmtPrice(snap.stallExtreme, snap.priceDecimals)}${snap.plusTickets > 0 ? ` · +${snap.plusTickets}` : snap.plusStatus !== "off" ? ` · pack ${snap.plusStatus}` : ""}`
                      : `Clock ${fmtDur(snap.stallElapsedMs)}/${fmtDur(snap.stallLimitMs)} · extreme ${fmtPrice(snap.stallExtreme, snap.priceDecimals)}${snap.plusTickets > 0 ? ` · +${snap.plusTickets}` : ""}`
                }
              />
              <Lamp
                ok={!snap.pauseNewOpens}
                warn={snap.pauseNewOpens}
                label="Regime"
                detail={snap.pauseNewOpens ? "Extreme — no new opens" : snap.regime}
              />
              <Lamp
                ok
                label="Flat rule"
                detail={!live ? "Waiting" : snap.flat ? "Short-only (no buy)" : `${snap.bias} — both ±1`}
              />
            </div>
          </section>

          <aside className="flex flex-col gap-4">
            <div className="rounded-xl border border-border bg-surface p-4">
              <h2 className="text-sm font-medium tracking-tight">Working limits</h2>
              <p className="mt-1 text-xs text-muted">At most ±1 step. Limit only. From the live book.</p>
              <ul className="mt-3 space-y-2">
                {!live || snap.orders.length === 0 ? (
                  <li className="rounded-md border border-dashed border-border px-3 py-4 text-sm text-muted">
                    {live ? "No resting orders" : "Load account to see open limits"}
                  </li>
                ) : (
                  snap.orders.map((o) => (
                    <li
                      key={o.id}
                      className="flex items-center justify-between rounded-md border border-border bg-raised px-3 py-2.5"
                    >
                      <div>
                        <div
                          className={cn(
                            "text-xs uppercase tracking-wider",
                            o.side === "sell" ? "text-short" : "text-long",
                          )}
                        >
                          {o.side}
                        </div>
                        <div className="font-mono text-sm tabular-nums">{fmtPrice(o.price)}</div>
                      </div>
                      <div className="text-right font-mono text-xs tabular-nums text-muted">
                        {fmtQty(o.qty)}
                        <div>{fmtUsd(o.notional, 1)}</div>
                      </div>
                    </li>
                  ))
                )}
              </ul>
            </div>

            <div className="rounded-xl border border-border bg-surface p-4">
              <h2 className="text-sm font-medium tracking-tight">Position</h2>
              <dl className="mt-3 space-y-2 font-mono text-sm tabular-nums">
                <Row k="Bias" v={live ? snap.bias : "—"} />
                <Row k="Size" v={live ? fmtQty(snap.position.size) : "—"} />
                <Row k="Entry" v={live ? fmtPrice(snap.position.entry) : "—"} />
                <Row k="Notional" v={live ? fmtUsd(snap.positionNotional, 1) : "—"} />
                <Row k="Last fill" v={live ? fmtPrice(snap.lastFillPrice ?? 0) : "—"} />
              </dl>
            </div>

            <div className="rounded-xl border border-border bg-surface p-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-medium tracking-tight">Dynamic ATR</h2>
                  <p className="mt-0.5 text-xs text-muted">clamp(ATR% × 0.8, 0.30, 1.00)</p>
                </div>
                <Switch
                  checked={snap.dynamicSpacing}
                  onCheckedChange={toggleDynamic}
                  aria-label="Dynamic ATR spacing"
                />
              </div>
            </div>

            <div className="rounded-xl border border-border bg-surface p-4">
              <h2 className="text-sm font-medium tracking-tight">Lighter account</h2>
              <p className="mt-1 text-xs text-muted">
                Reads collateral, AUDUSD position, and open limits from the account API. API key stays in this session only.
              </p>
              {connected ? (
                <div className="mt-3 space-y-3">
                  <p className="font-mono text-sm tabular-nums text-fg">
                    {accountLabel}
                    {creds?.privateKey ? ` · key ${creds.apiKeyIndex}` : " · view only"}
                  </p>
                  {!canTrade && (
                    <p className="text-xs text-warn">API private key required to arm and place limits.</p>
                  )}
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      if (creds) setIndexDraft(String(creds.accountIndex));
                      disconnect();
                    }}
                    className="min-h-11 w-full"
                  >
                    Disconnect
                  </Button>
                </div>
              ) : (
                <form
                  className="mt-3 space-y-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const accountIndex = Number(indexDraft);
                    const apiKeyIndex = Number(keyIndexDraft);
                    if (!Number.isFinite(accountIndex)) return;
                    void connect({
                      accountIndex,
                      apiKeyIndex: Number.isFinite(apiKeyIndex) ? apiKeyIndex : 4,
                      privateKey: keyDraft.trim(),
                    });
                  }}
                >
                  <label className="block text-xs uppercase tracking-wider text-muted">
                    Account index
                    <Input
                      className="mt-1.5"
                      inputMode="numeric"
                      value={indexDraft}
                      onChange={(e) => setIndexDraft(e.target.value)}
                      required
                    />
                  </label>
                  <label className="block text-xs uppercase tracking-wider text-muted">
                    API key index
                    <Input
                      className="mt-1.5"
                      inputMode="numeric"
                      value={keyIndexDraft}
                      onChange={(e) => setKeyIndexDraft(e.target.value)}
                    />
                  </label>
                  <label className="block text-xs uppercase tracking-wider text-muted">
                    API private key
                    <Input
                      className="mt-1.5"
                      type="password"
                      autoComplete="off"
                      value={keyDraft}
                      onChange={(e) => setKeyDraft(e.target.value)}
                    />
                  </label>
                  <Button variant="arm" type="submit" className="min-h-11 w-full">
                    Load live account
                  </Button>
                </form>
              )}
              <p className="mt-3 flex items-start gap-2 text-xs text-muted">
                <Activity className="mt-0.5 size-3.5 shrink-0" />
                Arming places real AUDUSD limits on Lighter. Size is ${snap.orderNotional} per level.
              </p>
            </div>
          </aside>
        </div>

        <LogBlotter snap={snap} />
      </main>
    </div>
  );
}

function Stat({
  label,
  value,
  mono,
  tone,
  className,
}: {
  label: string;
  value: string;
  mono?: boolean;
  tone?: "long" | "short";
  className?: string;
}) {
  return (
    <div className="bg-surface px-3 py-3 sm:px-4">
      <div className="text-xs uppercase tracking-wider text-muted">{label}</div>
      <div
        className={cn(
          "mt-1 text-sm font-medium tabular-nums sm:text-base",
          mono && "font-mono",
          tone === "long" && "text-long",
          tone === "short" && "text-short",
          className,
        )}
      >
        {value}
      </div>
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="font-sans text-xs uppercase tracking-wider text-muted">{k}</dt>
      <dd className="text-fg">{v}</dd>
    </div>
  );
}
