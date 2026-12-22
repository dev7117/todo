import { useCallback, useEffect, useMemo, useState } from "react";
import { CalendarDays, ChevronDown } from "lucide-react";
import { hour, meetingSummary, meetingWindow, onViewedDay, schedule, timeline, type BarDay, type Meeting, type MeetingWindow, type Schedule } from "../lib/meetings";

type VisibilityControl = { pending: boolean; change: (id: number, hidden: boolean) => void };
function HideButton({ meeting, pending, change }: VisibilityControl & { meeting: { id: number; title: string } }) {
  return <button type="button" aria-label={`Hide ${meeting.title}`} disabled={pending}
    onClick={() => change(meeting.id, true)}
    className="shrink-0 rounded px-1 min-h-6 text-[10px] font-medium text-muted hover:bg-accent/20 focus-visible:outline focus-visible:outline-2 disabled:opacity-50">Hide</button>;
}

function Timeline({ data, now, pending, change }: VisibilityControl & { data: Schedule; now: number | null }) {
  const { visible, from, to, ticks } = useMemo(() => timeline(data), [data]);
  const position = (duration: number) => `${100 * duration / (to - from)}%`;
  return <>
    {data.allDay.length > 0 && <div aria-label="All-day meetings" role="group" className="mb-3 border-b border-edge pb-2">
      <p className="mb-1 text-xs font-semibold text-muted">All day</p>
      <ul className="space-y-1 text-sm">{data.allDay.map(m => <li key={m.id} className="flex items-center justify-between gap-2"><span className="min-w-0 [overflow-wrap:anywhere]">{m.title}</span><HideButton meeting={m} pending={pending} change={change} /></li>)}</ul>
    </div>}
    <div className="relative ml-11 my-3" aria-label={data.window.label === "Today" ? "Today's timeline" : `${data.window.label} timeline`} role="group" style={{ height: (to - from) / hour * 52 }}>
      {ticks.map(t => <div key={t} className="absolute inset-x-0 border-t border-edge" style={{ top: position(t - from) }}>
        <span className="absolute right-full mr-2 -translate-y-1/2 whitespace-nowrap text-[10px] tabular text-muted">{data.window.hourLabel(t)}</span>
      </div>)}
      {visible.map(m => {
        const range = `${data.window.time(m.start)} – ${data.window.time(m.end)}`;
        return <div key={m.id} className="absolute pr-0.5 pb-px" style={{
          top: position(m.start - from), height: position(m.end - m.start),
          left: `${100 * m.col / m.cols}%`, width: `${100 / m.cols}%`,
        }}>
          <div title={m.title + " · " + range} className="relative h-full overflow-hidden rounded-md border-l-2 border-blue bg-blue/10 pl-1.5 pr-8 text-xs leading-3">
            <p className="truncate font-semibold">{m.title}</p>
            <span className="absolute right-0 top-0"><HideButton meeting={m} pending={pending} change={change} /></span>
            <p className="truncate text-[10px] tabular text-muted">{range}</p>
          </div>
        </div>;
      })}
      {now !== null && now >= from && now < to && <div role="img" aria-label="Current time" className="pointer-events-none absolute inset-x-0 border-t border-accent"
        style={{ top: position(now - from) }}><span className="absolute -left-1 -top-1 size-2 rounded-full bg-accent" /></div>}
    </div>
  </>;
}

/** Today's meeting window and the rows around it, refreshed on focus and at the 4 AM reset. */
export function useMeetingSource() {
  const [source, setSource] = useState<{ reference: BarDay; window: MeetingWindow; rows: Meeting[] } | null>(null);
  const [revision, setRevision] = useState(0);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    let active: AbortController;
    let rollover: number;
    async function refresh() {
      active?.abort();
      clearTimeout(rollover);
      const controller = active = new AbortController();
      const options = { signal: controller.signal, cache: "no-store" } as const;
      try {
        const bar = await fetch("/api/bar", options);
        if (!bar.ok) throw new Error();
        const reference = await bar.json();
        if (!reference.day || !reference.tz) throw new Error();
        const range = meetingWindow(reference);
        if (controller.signal.aborted) return;
        const bounds = new URLSearchParams({
          start: new Date(range.days[0]).toISOString(), end: new Date(range.days[8]).toISOString(),
        });
        const response = await fetch("/api/meetings?" + bounds, options);
        if (!response.ok) throw new Error();
        const rows: Meeting[] = await response.json();
        if (!controller.signal.aborted) {
          setSource({ reference, window: range, rows });
          setNow(Date.now());
          setFailed(false);
          const untilReset = range.days[1] - Date.now();
          rollover = window.setTimeout(refresh, untilReset > 0 ? untilReset : 60_000);
        }
      } catch {
        if (!controller.signal.aborted) { setFailed(true); setSource(null); }
      }
    }
    void refresh();
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    window.addEventListener("focus", refresh);
    return () => {
      active?.abort();
      clearTimeout(rollover);
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [revision]);
  const bump = useCallback(() => setRevision(value => value + 1), []);
  return { source, setSource, failed, now, revision, bump };
}
export type MeetingSource = ReturnType<typeof useMeetingSource>;

/** The rest of today's timed meetings, as a compact list. */
function DayList({ data, now }: { data: Schedule; now: number }) {
  const [start, end] = data.window.days;
  const today = data.timed.filter(m => m.start < end && m.end > start);
  if (!today.length && !data.allDay.length) return <p className="py-3 text-sm text-muted">No meetings today.</p>;
  return <ul aria-label="Today's meetings" className="mt-1">
    {data.allDay.map(m => <li key={"d" + m.id} className="meeting-row">
      <span className="text-right text-xs font-medium text-muted">All day</span><span className="meeting-bar" aria-hidden="true" />
      <span className="min-w-0 truncate font-medium">{m.title}</span>
    </li>)}
    {today.map(m => <li key={m.id} className="meeting-row" data-past={m.end <= now || undefined}>
      <span className="text-right text-[0.8125rem] tabular">{data.window.time(m.start)}</span>
      <span className="meeting-bar" aria-hidden="true" />
      <span className="min-w-0 truncate font-medium" title={m.title}>{m.title}</span>
    </li>)}
  </ul>;
}

export default function MeetingsCard({ meetings, defaultExpanded = false, className = "" }: {
  meetings: MeetingSource; defaultExpanded?: boolean; className?: string;
}) {
  const { source, setSource, failed, now, revision, bump } = meetings;
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [offsetDays, setOffsetDays] = useState(0);
  const [view, setView] = useState<{ window: MeetingWindow; rows: Meeting[] } | null>(null);
  const [viewFailed, setViewFailed] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [pending, setPending] = useState(false);
  const [writeFailed, setWriteFailed] = useState(false);

  const viewedWindow = useMemo(() => source ? meetingWindow(source.reference, offsetDays) : null, [source, offsetDays]);
  useEffect(() => {
    if (!expanded || !viewedWindow) return;
    const controller = new AbortController();
    setViewFailed(false);
    async function loadDay() {
      try {
        const bounds = new URLSearchParams({ start: new Date(viewedWindow!.days[0]).toISOString(),
          end: new Date(viewedWindow!.days[1]).toISOString() });
        const response = await fetch("/api/meetings?" + bounds, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const rows: Meeting[] = await response.json();
        if (!controller.signal.aborted) setView({ window: viewedWindow!, rows });
      } catch {
        if (!controller.signal.aborted) { setViewFailed(true); setView(null); }
      }
    }
    void loadDay();
    return () => controller.abort();
  }, [expanded, viewedWindow, revision]);

  async function change(id: number, hidden: boolean) {
    setPending(true);
    setWriteFailed(false);
    try {
      const response = await fetch(`/api/meetings/${id}`, { method: "PATCH",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hidden }) });
      if (!response.ok) throw new Error();
      const meeting: Meeting = await response.json();
      const replace = (rows: Meeting[]) => rows.map(row => row.id === id ? meeting : row);
      setSource(current => current && { ...current, rows: replace(current.rows) });
      setView(current => current && { ...current, rows: replace(current.rows) });
      // Abort any reads started before this write and refresh both independent windows.
      bump();
    } catch { setWriteFailed(true); }
    finally { setPending(false); }
  }

  const currentView = view && viewedWindow && view.window.day === viewedWindow.day ? view : null;
  const data = currentView ? schedule(currentView.window, currentView.rows) : null;
  const hidden = currentView?.rows.filter(m => m.hidden && onViewedDay(currentView.window, m)) ?? [];
  const message = failed ? "Meetings unavailable" : "Loading meetings…";
  const today = source ? schedule(source.window, source.rows) : null;
  const count = today ? today.timed.filter(m => m.start < today.window.days[1] && m.end > today.window.days[0]).length + today.allDay.length : 0;
  return <section aria-labelledby="meetings-title" className={`panel panel-pad ${className}`}>
    <h2 aria-labelledby="meetings-title" className="panel-title">
      <button type="button" aria-expanded={expanded} aria-controls="meetings-details" onClick={() => setExpanded(open => !open)}
        className="-m-1 flex w-full min-w-0 items-center gap-2.5 rounded-xl p-1 text-left">
        <CalendarDays size={19} className="shrink-0 text-blue" aria-hidden /><span id="meetings-title">Meetings</span>
        {count > 0 && <span className="count-badge" aria-hidden="true">{count}</span>}
        <span className="min-w-0 flex-1 truncate text-xs font-normal tracking-normal text-muted max-lg:sr-only sm:text-sm">{!expanded && (today ? meetingSummary(today, now) : message)}</span>
        <span className="icon-btn" aria-hidden="true"><ChevronDown size={16} className={expanded ? "rotate-180 transition-transform" : "transition-transform"} /></span>
      </button>
    </h2>
    {!expanded && today && <DayList data={today} now={now} />}
    <div id="meetings-details" hidden={!expanded} className="pt-3">
      {expanded && <>
        {viewedWindow && <div className="mb-2 flex flex-wrap items-center justify-between gap-2" aria-label="Meeting day navigation" role="group">
          <span className="text-sm font-medium" aria-live="polite">{viewedWindow.label}</span>
          <div className="flex items-center gap-1">
            <button type="button" aria-label="Previous day" className="btn-ghost p-2" onClick={() => setOffsetDays(value => value - 1)}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>
            </button>
            <button type="button" className="btn-ghost px-2 py-1 text-xs disabled:opacity-40" disabled={offsetDays === 0} onClick={() => setOffsetDays(0)}>Today</button>
            <button type="button" aria-label="Next day" className="btn-ghost p-2" onClick={() => setOffsetDays(value => value + 1)}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
            </button>
          </div>
        </div>}
        {writeFailed && <p role="status" className="mb-2 text-sm text-muted">Couldn't update this meeting. Please try again.</p>}
        {hidden.length > 0 && <div className="mb-3 text-xs text-muted">
          <div className="flex items-center justify-between gap-2"><span>{hidden.length} hidden</span>
            <button type="button" aria-expanded={showHidden} aria-controls="hidden-meetings" className="btn-ghost px-2 py-1"
              onClick={() => setShowHidden(value => !value)}>{showHidden ? "Hide" : "Show"}</button>
          </div>
          <ul id="hidden-meetings" aria-label="Hidden meetings" hidden={!showHidden} className="mt-1 space-y-2">
            {hidden.map(m => <li key={m.id} className="flex items-center justify-between gap-2">
              <div className="min-w-0"><p className="[overflow-wrap:anywhere]">{m.title}</p>
                <p className="tabular">{m.all_day ? "All day" : `${currentView!.window.time(Date.parse(m.start_at))} – ${currentView!.window.time(Date.parse(m.end_at))}`}</p></div>
              <button type="button" aria-label={`Unhide ${m.title}`} disabled={pending} className="btn-ghost shrink-0 px-2 py-1"
                onClick={() => void change(m.id, false)}>Unhide</button>
            </li>)}
          </ul>
        </div>}
        {data ? <Timeline data={data} now={offsetDays === 0 ? now : null} pending={pending} change={change} />
          : <p role="status" className="text-sm text-muted">{viewFailed ? "Meetings unavailable" : source ? "Loading meetings…" : message}</p>}
      </>}
    </div>
  </section>;
}
