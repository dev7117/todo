import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { AlarmClock, ChevronDown } from "lucide-react";

type Day = "weekday" | "weekend";
type States = Record<"next" | "source" | "next_time" | "next_enabled" | "override" | "done_today" | "awake_today"
  | `${Day}_enabled` | `${Day}_time`, string>;
type Failure = "unconfigured" | "unavailable" | "write_failed";
type Snapshot = { status: "ok"; states: States; next_day: "today" | "tomorrow" | "other" | null }
  | { status: "loading" | Failure; states?: States };
const cleared = "1970-01-01 00:00:00";
const button = "btn btn-ghost btn-sm";
const timeField = "field field-sm min-w-0 tabular";

function clockLabel(hm: string) {
  if (hm === "unknown") return "—";
  const hour = Number(hm.slice(0, 2));
  return `${hour % 12 || 12}:${hm.slice(3, 5)} ${hour < 12 ? "AM" : "PM"}`;
}

const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" });

function overrideLabel(stamp: string) {
  // The override helper stores a local date and clock without an offset.
  const [year, month, day] = stamp.slice(0, 10).split("-").map(Number);
  return `${weekday.format(Date.UTC(year, month - 1, day))} ${clockLabel(stamp.slice(11, 16))}`;
}

function scheduledLabel(states: States, timeZone?: string) {
  const clock = clockLabel(states.next_time);
  if (!timeZone) return clock;
  const day = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone }).format(new Date(states.next));
  return `${day} ${clock}`;
}

function summary(alarm: Snapshot, timeZone?: string) {
  switch (alarm.status) {
    case "loading": return "Loading alarm…";
    case "unconfigured": return "Not configured.";
    case "unavailable": return "Home Assistant unavailable.";
    case "write_failed": return "Couldn’t confirm the change with Home Assistant.";
  }
  const { next, source } = alarm.states;
  if (next === "unknown") return "No alarm scheduled";
  const suffix = source === "override" ? " · one-time" : "";
  if (alarm.next_day === "other") return `No alarm tomorrow · next ${scheduledLabel(alarm.states, timeZone)}${suffix}`;
  const day = alarm.next_day === "today" ? "Today" : "Tomorrow";
  return `${day} ${clockLabel(alarm.states.next_time)}${suffix}`;
}

// Short status for the tile; the details panel carries the full sentence.
const tileStatus = { loading: "Loading…", unconfigured: "Not set up", unavailable: "Unavailable", write_failed: "Not confirmed" };
const repeatLabels: Record<string, string> = { weekday: "Weekdays", weekend: "Weekends", override: "One-time" };

/** The glance tile: a big clock, then when and how often. */
function tileDisplay(alarm: Snapshot, timeZone?: string): { value: ReactNode; meta: string } {
  if (alarm.status !== "ok") return { value: "—", meta: tileStatus[alarm.status] };
  const { next, next_time, source } = alarm.states;
  if (next === "unknown") return { value: "Off", meta: "Nothing scheduled" };
  const clock = clockLabel(next_time);
  const value = <>{clock.slice(0, -3)}<small>{clock.slice(-3)}</small></>;
  const repeat = repeatLabels[source] ?? source;
  if (alarm.next_day === "other") {
    const day = timeZone ? new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone }).format(new Date(next)) : "later";
    return { value, meta: `No alarm tomorrow · next ${day} · ${repeat}` };
  }
  return { value, meta: `${alarm.next_day === "today" ? "Today" : "Tomorrow"} · ${repeat}` };
}

function formTime(form: HTMLFormElement) {
  return String(new FormData(form).get("time")).slice(0, 5) + ":00";
}

export default function AlarmCard({ timeZone, className = "" }: { timeZone?: string; className?: string }) {
  const [alarm, setAlarm] = useState<Snapshot>({ status: "loading" });
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const active = useRef<AbortController>();
  const writing = useRef(false);

  const request = useCallback(async (action = "", body?: object) => {
    if (writing.current) return;
    active.current?.abort();
    const controller = active.current = new AbortController();
    writing.current = body !== undefined;
    setBusy(true);
    const failed = (status: Failure) => setAlarm(last => ({ status, states: last.states }));
    try {
      const response = await fetch("/api/alarm" + action, {
        signal: controller.signal, cache: "no-store", ...(body !== undefined && {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        }),
      });
      const data: Snapshot = await response.json();
      if (controller.signal.aborted) return;
      if (data.status === "ok" && response.ok && data.states) {
        setAlarm(data);
        setRevision(n => n + 1);
      } else if (data.status === "unconfigured" || data.status === "write_failed") {
        failed(data.status);
      } else {
        failed("unavailable");
      }
    } catch {
      if (!controller.signal.aborted) failed(body ? "write_failed" : "unavailable");
    } finally {
      if (!controller.signal.aborted) {
        writing.current = false;
        setBusy(false);
      }
    }
  }, []);

  useEffect(() => {
    const refresh = () => { void request(); };
    refresh();
    window.addEventListener("focus", refresh);
    return () => { active.current?.abort(); window.removeEventListener("focus", refresh); };
  }, [request]);

  const states = alarm.status === "ok" ? alarm.states : undefined;
  const override = states && states.override !== cleared ? states.override : undefined;
  const done = states?.done_today === "on";
  const awake = alarm.states?.awake_today === "on";
  const display = tileDisplay(alarm, timeZone);
  const day = states?.source === "weekday" || states?.source === "weekend" ? states.source : null;
  const scheduleOn = states && states.next !== "unknown" && (day ? states[`${day}_enabled`] === "on" : states.source === "override");
  const toggleable = !!states && states.next !== "unknown" && (!!day || states.source === "override");
  return <section aria-labelledby="alarm-title" data-expanded={expanded || undefined} className={`tile tile-gold glance-alarm ${className}`}>
    <h2 aria-labelledby="alarm-title">
      <button type="button" aria-expanded={expanded} aria-controls="alarm-details"
        onClick={() => setExpanded(open => !open)} className="-m-1 flex w-[calc(100%+0.5rem)] min-w-0 flex-col items-start rounded-xl p-1 text-left">
        <span className="tile-cap w-full">
          <AlarmClock size={18} className="shrink-0" aria-hidden /><span id="alarm-title" className="whitespace-nowrap">Next alarm</span>
          {states && awake && <span className="tag tag-success shrink-0">Awake</span>}
          <ChevronDown size={14} aria-hidden className={`shrink-0 opacity-70 max-sm:hidden ${expanded ? "rotate-180" : ""}`} />
        </span>
        <span className={`tile-value tabular pr-12 ${toggleable && !scheduleOn ? "opacity-50" : ""}`}>{display.value}</span>
        <span className="tile-meta block max-w-full truncate">{display.meta}</span>
      </button>
    </h2>
    {toggleable && <button type="button" role="switch" aria-checked={!!scheduleOn} disabled={busy}
      aria-label={day ? `${day === "weekday" ? "Weekday" : "Weekend"} alarm` : "One-time alarm"}
      className="switch absolute right-4 top-[46px] sm:right-5 sm:top-[50px]"
      onClick={() => void request(day ? `/${day}/enabled` : "/override/clear", day ? { enabled: !scheduleOn } : {})} />}
    <div id="alarm-details" hidden={!expanded} className="mt-3 border-t border-edge pt-1">
      {states ? <div className="my-3">
        {states.next === "unknown" ? <p className="font-semibold">No alarm scheduled</p> : <>
          <p className="flex flex-wrap items-center gap-2 text-sm text-muted">{states.source} · {states.next_enabled === "on" ? "enabled" : "disabled"}
            {done && <span className="tag">Done for today</span>}</p>
          <p className="text-xs text-muted">Scheduled <time dateTime={states.next}>{scheduledLabel(states, timeZone)}</time></p>
        </>}
      </div> : <p className="my-2 text-sm text-muted" role="status">
        {summary(alarm, timeZone)}
      </p>}
      <div className="space-y-1 border-t border-edge py-3">
        <button type="button" role="switch" aria-checked={awake} aria-describedby="alarm-awake-hint"
          disabled={!states || busy} onClick={() => void request("/awake-today", { enabled: !awake })}
          className="flex items-center gap-2 text-sm font-medium disabled:opacity-60">
          <span aria-hidden className={`flex h-5 w-9 items-center rounded-full px-0.5 ${awake ? "justify-end bg-accent" : "bg-muted"}`}>
            <span className="h-4 w-4 rounded-full bg-panel" />
          </span>
          Awake for the day
        </button>
        <p id="alarm-awake-hint" className="text-xs text-muted">Turning this off before noon re-arms today's alarms.</p>
      </div>
      {alarm.status !== "unconfigured" && alarm.status !== "loading" && <>
        <fieldset key={states ? revision : "offline"} disabled={!states || busy} className="min-w-0 space-y-3 disabled:opacity-60">
          <legend className="sr-only">Alarm controls</legend>
          <form className="border-t border-edge pt-3" onSubmit={e => {
            e.preventDefault();
            void request("/override", { time: formTime(e.currentTarget) });
          }}>
            <label htmlFor="alarm-override" className="text-sm font-medium">Tomorrow’s override</label>
            {override && <p className="text-xs text-muted">Set for {overrideLabel(override)}</p>}
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <input id="alarm-override" name="time" type="time" step="60" min="04:00" max="11:59:59" required
                className={timeField} defaultValue={override?.slice(11, 16) ?? ""} />
              <button className={button}>Set</button>
              <button type="button" className="btn btn-quiet btn-sm" disabled={!override}
                onClick={() => void request("/override/clear", {})}>Clear</button>
            </div>
          </form>
          <div className="space-y-2 border-t border-edge pt-3">{(["weekday", "weekend"] as const).map(day => {
            const label = day === "weekday" ? "Weekday" : "Weekend";
            return <form key={day} className="flex flex-wrap items-center gap-2" onSubmit={e => {
              e.preventDefault();
              void request(`/${day}/time`, { time: formTime(e.currentTarget) });
            }}>
              <label className="flex min-w-20 items-center gap-2 text-sm">
                <input type="checkbox" checked={states?.[`${day}_enabled`] === "on"} aria-label={label + " enabled"}
                  onChange={e => void request(`/${day}/enabled`, { enabled: e.target.checked })} />{label}
              </label>
              <input name="time" aria-label={label + " time"} type="time" step="60" required className={timeField}
                defaultValue={states?.[`${day}_time`].slice(0, 5) ?? ""} />
              <button className={button} aria-label={"Save " + day + " time"}>Save</button>
            </form>;
          })}</div>
          <button className={button} disabled={done} onClick={() => void request("/skip-today", {})}>Skip today</button>
        </fieldset>
        {states ? <p className="mt-3 text-xs leading-relaxed text-muted">Once done, a later time waits until the 4 AM reset.
          {" "}Set a past time this morning and it starts at the next quarter hour if you’re in bed.
          {" "}Times before 04:00 or from 12:00 on won’t ring.</p> :
          <button className={button + " mt-3"} disabled={busy} onClick={() => void request()}>Retry</button>}
      </>}
    </div>
  </section>;
}
