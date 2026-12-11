import { useEffect, useMemo, useState } from "react";
import type { CalendarEntry, MeResponse } from "@famesurge/shared";
import { api } from "./api";
import { Panel } from "./App";
import { navigate } from "./router";

type Workspace = MeResponse["workspaces"][number];

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const time = new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" });
const monthName = new Intl.DateTimeFormat("en", { month: "long", year: "numeric" });
const dayName = new Intl.DateTimeFormat("en", { weekday: "short", month: "short", day: "numeric" });
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** Monday-first weeks covering the month. */
function gridFor(year: number, month: number): Date[] {
  const first = new Date(year, month, 1);
  const start = new Date(year, month, 1 - ((first.getDay() + 6) % 7));
  const last = new Date(year, month + 1, 0);
  const days = Math.ceil(((last.getTime() - start.getTime()) / 86_400_000 + 1) / 7) * 7;
  return Array.from({ length: days }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
}

export function CalendarView({ ws }: { ws: Workspace }) {
  const now = new Date();
  const [cursor, setCursor] = useState({ y: now.getFullYear(), m: now.getMonth() });
  const [entries, setEntries] = useState<CalendarEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const days = useMemo(() => gridFor(cursor.y, cursor.m), [cursor]);

  useEffect(() => {
    setEntries(null);
    setError(null);
    // A day either side, so local days near midnight UTC are covered.
    const from = new Date(days[0]!.getTime() - 86_400_000).toISOString().slice(0, 10);
    const to = new Date(days[days.length - 1]!.getTime() + 2 * 86_400_000).toISOString().slice(0, 10);
    api.calendar(ws.id, from, to).then(setEntries, (e) => setError(e instanceof Error ? e.message : "Couldn't load the calendar."));
  }, [ws.id, days]);

  const byDay = useMemo(() => {
    const m = new Map<string, CalendarEntry[]>();
    for (const e of entries ?? []) {
      const k = ymd(new Date(e.at));
      m.set(k, [...(m.get(k) ?? []), e]);
    }
    return m;
  }, [entries]);

  const shift = (delta: number) => setCursor((c) => ({ y: c.m + delta < 0 ? c.y - 1 : c.m + delta > 11 ? c.y + 1 : c.y, m: (c.m + delta + 12) % 12 }));
  const open = (e: CalendarEntry) => navigate(`/sites/${e.siteId}/posts/${e.id}`);
  const today = ymd(now);
  const inMonth = (d: Date) => d.getMonth() === cursor.m;
  const monthEntries = (entries ?? []).filter((e) => {
    const d = new Date(e.at);
    return d.getMonth() === cursor.m && d.getFullYear() === cursor.y;
  });
  const scheduledCount = monthEntries.filter((e) => e.status === "scheduled").length;
  const publishedCount = monthEntries.length - scheduledCount;

  return (
    <Panel title="Calendar" lede={`Scheduled and published articles across every site in ${ws.name}. Times are in your time zone.`}>
      {error && <p className="notice" role="alert">{error}</p>}
      <div className="cal-head">
        <div className="cal-nav">
          <button className="btn quiet small" onClick={() => shift(-1)} aria-label="Previous month">‹</button>
          <h2>{monthName.format(new Date(cursor.y, cursor.m, 1))}</h2>
          <button className="btn quiet small" onClick={() => shift(1)} aria-label="Next month">›</button>
          {(cursor.y !== now.getFullYear() || cursor.m !== now.getMonth()) && (
            <button className="link small" onClick={() => setCursor({ y: now.getFullYear(), m: now.getMonth() })}>Today</button>
          )}
        </div>
        <p className="cal-sum muted">
          {entries ? `${publishedCount} published, ${scheduledCount} scheduled` : "Loading…"}
        </p>
      </div>

      <div className="cal-grid" role="grid" aria-label="Month">
        {WEEKDAYS.map((d) => <div key={d} className="cal-wd" role="columnheader">{d}</div>)}
        {days.map((d) => {
          const k = ymd(d);
          const list = byDay.get(k) ?? [];
          return (
            <div key={k} role="gridcell" className={`cal-day${inMonth(d) ? "" : " out"}${k === today ? " today" : ""}`}>
              <span className="cal-date">{d.getDate()}</span>
              {list.slice(0, 4).map((e) => (
                <button key={e.id} className={`cal-entry ${e.status}`} onClick={() => open(e)} title={`${e.title} · ${e.siteName}`}>
                  <span className="cal-time">{time.format(new Date(e.at))}</span> {e.title}
                </button>
              ))}
              {list.length > 4 && <span className="cal-more">+{list.length - 4} more</span>}
            </div>
          );
        })}
      </div>

      <div className="cal-agenda">
        {monthEntries.length === 0 && entries && <p className="muted">Nothing scheduled or published this month.</p>}
        {[...new Set(monthEntries.map((e) => ymd(new Date(e.at))))].map((k) => (
          <section key={k}>
            <h3>{dayName.format(new Date(`${k}T12:00:00`))}</h3>
            <ul>
              {(byDay.get(k) ?? []).map((e) => (
                <li key={e.id}>
                  <button className={`cal-entry ${e.status}`} onClick={() => open(e)}>
                    <span className="cal-time">{time.format(new Date(e.at))}</span> {e.title}
                    <small>{e.siteName} · {e.status === "scheduled" ? "Scheduled" : "Published"}</small>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>

      <p className="cal-key fine">
        <span className="cal-entry scheduled">Scheduled</span> <span className="cal-entry published">Published</span> Open an article to schedule it: Schedule is next to Publish.
      </p>
    </Panel>
  );
}
