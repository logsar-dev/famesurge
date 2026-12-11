import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Metrics, SeriesPoint } from "@famesurge/shared";

/** Brand moss, stepped up to pass the chart chroma floor (validated against #fbfbf8). */
export const SERIES = "#17784f";

export type MetricKey = "clicks" | "impressions" | "ctr" | "position";

export const METRICS: Record<MetricKey, { label: string; short: string; lowerIsBetter?: boolean }> = {
  clicks: { label: "Clicks", short: "Clicks" },
  impressions: { label: "Impressions", short: "Impr." },
  ctr: { label: "Click-through rate", short: "CTR" },
  position: { label: "Average position", short: "Position", lowerIsBetter: true },
};

const nf0 = new Intl.NumberFormat("en");
const nfCompact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

export function formatMetric(key: MetricKey, v: number | null, compact = false): string {
  if (v === null || Number.isNaN(v)) return "—";
  if (key === "ctr") return `${(v * 100).toFixed(v < 0.1 ? 1 : 0)}%`;
  if (key === "position") return v.toFixed(1);
  return compact && v >= 10_000 ? nfCompact.format(v) : nf0.format(Math.round(v));
}

const dateFmt = new Intl.DateTimeFormat("en", { day: "numeric", month: "short", timeZone: "UTC" });
const dateFmtLong = new Intl.DateTimeFormat("en", { day: "numeric", month: "short", year: "numeric", weekday: "short", timeZone: "UTC" });
const d = (iso: string) => new Date(`${iso}T00:00:00Z`);

/** Percentage change, or null when there is nothing to compare. For position, the change in places. */
export function delta(key: MetricKey, cur: Metrics, prev: Metrics): { text: string; good: boolean | null } | null {
  const a = cur[key];
  const b = prev[key];
  if (a === null || b === null) return null;
  if (key === "position") {
    const diff = a - b;
    if (Math.abs(diff) < 0.05) return { text: "no change", good: null };
    return { text: `${diff < 0 ? "↑" : "↓"} ${Math.abs(diff).toFixed(1)}`, good: diff < 0 };
  }
  if (b === 0) return a === 0 ? null : { text: "new", good: true };
  const pct = ((a - b) / b) * 100;
  if (Math.abs(pct) < 0.5) return { text: "no change", good: null };
  return { text: `${pct > 0 ? "↑" : "↓"} ${Math.abs(pct) >= 10 ? pct.toFixed(0).replace("-", "") : Math.abs(pct).toFixed(1)}%`, good: pct > 0 };
}

// ---------------------------------------------------------------- tiles

export function MetricTiles({
  current,
  previous,
  selected,
  onSelect,
  note,
}: {
  current: Metrics;
  previous: Metrics;
  selected: MetricKey;
  onSelect: (k: MetricKey) => void;
  note?: string;
}) {
  return (
    <div className="tiles" role="tablist" aria-label="Metric shown in the chart">
      {(Object.keys(METRICS) as MetricKey[]).map((k) => {
        const dl = delta(k, current, previous);
        return (
          <button key={k} role="tab" aria-selected={selected === k} className={selected === k ? "tile on" : "tile"} onClick={() => onSelect(k)}>
            <span className="tile-label">{METRICS[k].label}</span>
            <span className="tile-value">{formatMetric(k, current[k], true)}</span>
            <span className={`tile-delta ${dl?.good === true ? "up" : dl?.good === false ? "down" : ""}`}>
              {dl ? `${dl.text} ${note ?? "vs previous period"}` : "—"}
            </span>
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- range

export const RANGES = [
  { days: 7, label: "7 days" },
  { days: 28, label: "28 days" },
  { days: 90, label: "3 months" },
  { days: 180, label: "6 months" },
  { days: 486, label: "16 months" },
] as const;

const RANGE_KEY = "fs:range";
export function useRange(): [number, (d: number) => void] {
  const [days, setDays] = useState<number>(() => {
    try {
      const v = Number(localStorage.getItem(RANGE_KEY));
      return RANGES.some((r) => r.days === v) ? v : 28;
    } catch {
      return 28;
    }
  });
  const set = (v: number) => {
    setDays(v);
    try {
      localStorage.setItem(RANGE_KEY, String(v));
    } catch {
      /* storage unavailable */
    }
  };
  return [days, set];
}

export function RangePicker({ days, onChange, end }: { days: number; onChange: (d: number) => void; end?: string }) {
  return (
    <div className="range-row">
      <div className="seg" role="radiogroup" aria-label="Date range">
        {RANGES.map((r) => (
          <button key={r.days} role="radio" aria-checked={days === r.days} className={days === r.days ? "on" : ""} onClick={() => onChange(r.days)}>
            {r.label}
          </button>
        ))}
      </div>
      {end && <span className="fine">Data through {dateFmt.format(d(end))}. Search Console reports with a 2–3 day delay.</span>}
    </div>
  );
}

// ---------------------------------------------------------------- line chart

function niceTicks(min: number, max: number, count = 4): number[] {
  if (min === max) max = min + 1;
  const span = max - min;
  const step0 = span / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0) ?? 10 * mag;
  const out: number[] = [];
  for (let v = Math.floor(min / step) * step; v <= max + step * 0.001; v += step) out.push(Number(v.toFixed(10)));
  return out;
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(640);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => e && setW(Math.max(280, Math.floor(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

export function LineChart({ series, metric, height = 240 }: { series: SeriesPoint[]; metric: MetricKey; height?: number }) {
  const [wrapRef, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const invert = METRICS[metric].lowerIsBetter === true;

  const geo = useMemo(() => {
    const pad = { l: 48, r: 16, t: 12, b: 28 };
    const vals = series.map((p) => p[metric]);
    const present = vals.filter((v): v is number => v !== null);
    let lo = 0;
    let hi = present.length ? Math.max(...present) : 1;
    if (metric === "position") {
      lo = present.length ? Math.max(1, Math.floor(Math.min(...present))) : 1;
      hi = present.length ? Math.ceil(Math.max(...present)) : 10;
      if (hi - lo < 2) hi = lo + 2;
    }
    if (hi === 0) hi = metric === "ctr" ? 0.01 : 1;
    const ticks = niceTicks(lo, hi).filter((t) => (metric === "position" ? t >= 1 : true));
    const yMin = metric === "position" ? Math.min(lo, ticks[0] ?? lo) : 0;
    const yMax = Math.max(hi, ticks.at(-1) ?? hi);
    const iw = width - pad.l - pad.r;
    const ih = height - pad.t - pad.b;
    const x = (i: number) => pad.l + (series.length <= 1 ? iw / 2 : (i / (series.length - 1)) * iw);
    const y = (v: number) => {
      const f = (v - yMin) / (yMax - yMin || 1);
      return pad.t + (invert ? f : 1 - f) * ih;
    };
    // Break the line where a value is missing (position on a day with no impressions).
    const segs: string[] = [];
    let cur = "";
    vals.forEach((v, i) => {
      if (v === null) {
        if (cur) segs.push(cur);
        cur = "";
      } else cur += `${cur ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
    });
    if (cur) segs.push(cur);
    const xTickEvery = Math.max(1, Math.ceil(series.length / Math.max(2, Math.floor(iw / 90))));
    const xTicks = series.map((p, i) => ({ i, date: p.date })).filter(({ i }) => (series.length - 1 - i) % xTickEvery === 0);
    return { pad, iw, ih, x, y, ticks, segs, xTicks, vals };
  }, [series, metric, width, height, invert]);

  if (series.length === 0) return <div className="chart-empty">No data in this range yet.</div>;

  const pick = (clientX: number, rect: DOMRect) => {
    const rel = (clientX - rect.left) * (width / rect.width) - geo.pad.l;
    const i = Math.round((rel / geo.iw) * (series.length - 1));
    setHover(Math.max(0, Math.min(series.length - 1, i)));
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      setHover((h) => Math.max(0, Math.min(series.length - 1, (h ?? series.length - 1) + (e.key === "ArrowLeft" ? -1 : 1))));
    }
    if (e.key === "Escape") setHover(null);
  };

  const hp = hover !== null ? series[hover] : null;
  const hv = hover !== null ? geo.vals[hover] : null;

  return (
    <div className="chart" ref={wrapRef}>
      <div className="chart-head">
        <span className="chart-title">
          {METRICS[metric].label} per day{invert ? " (higher on the chart is better)" : ""}
        </span>
        <button className="link small" onClick={() => setTable((v) => !v)} aria-pressed={table}>
          {table ? "Show chart" : "Show as table"}
        </button>
      </div>
      {table ? (
        <div className="chart-table">
          <table className="table compact">
            <thead>
              <tr><th scope="col">Date</th><th scope="col" className="num">{METRICS[metric].label}</th></tr>
            </thead>
            <tbody>
              {[...series].reverse().map((p) => (
                <tr key={p.date}><td>{dateFmtLong.format(d(p.date))}</td><td className="num">{formatMetric(metric, p[metric])}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="chart-plot">
          <svg
            width="100%"
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label={`${METRICS[metric].label} per day, ${series[0]!.date} to ${series.at(-1)!.date}. Use left and right arrow keys to read each day.`}
            tabIndex={0}
            onKeyDown={onKey}
            onBlur={() => setHover(null)}
            onPointerMove={(e) => pick(e.clientX, e.currentTarget.getBoundingClientRect())}
            onPointerLeave={() => setHover(null)}
          >
            {geo.ticks.map((t) => (
              <g key={t}>
                <line x1={geo.pad.l} x2={width - geo.pad.r} y1={geo.y(t)} y2={geo.y(t)} className="grid" />
                <text x={geo.pad.l - 8} y={geo.y(t)} className="axis" textAnchor="end" dominantBaseline="middle">
                  {formatMetric(metric, t, true)}
                </text>
              </g>
            ))}
            {geo.xTicks.map(({ i, date }) => (
              <text key={date} x={geo.x(i)} y={height - 8} className="axis" textAnchor={i === 0 ? "start" : i === series.length - 1 ? "end" : "middle"}>
                {dateFmt.format(d(date))}
              </text>
            ))}
            {geo.segs.map((s, i) => (
              <path key={i} d={s} fill="none" stroke={SERIES} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            ))}
            {hover !== null && (
              <g pointerEvents="none">
                <line x1={geo.x(hover)} x2={geo.x(hover)} y1={geo.pad.t} y2={geo.pad.t + geo.ih} className="crosshair" />
                {hv != null && <circle cx={geo.x(hover)} cy={geo.y(hv)} r={4.5} fill={SERIES} stroke="#fbfbf8" strokeWidth={2} />}
              </g>
            )}
          </svg>
          {hp && (
            <div
              className="tip"
              role="status"
              style={{ left: `${(geo.x(hover!) / width) * 100}%`, transform: `translateX(${geo.x(hover!) > width * 0.7 ? "-100%" : "0"})` }}
            >
              <strong>{formatMetric(metric, hp[metric])}</strong>
              <span className="tip-key"><i style={{ background: SERIES }} />{METRICS[metric].label}</span>
              <small>{dateFmtLong.format(d(hp.date))}</small>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- sparkline

export function Sparkline({ values, label }: { values: number[]; label: string }) {
  const w = 120;
  const h = 32;
  if (values.length < 2) return <span className="spark-empty" aria-hidden="true" />;
  const max = Math.max(...values, 1);
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * (w - 4) + 2).toFixed(1)},${(h - 3 - (v / max) * (h - 6)).toFixed(1)}`);
  return (
    <svg className="spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={label}>
      <polyline points={pts.join(" ")} fill="none" stroke={SERIES} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}
