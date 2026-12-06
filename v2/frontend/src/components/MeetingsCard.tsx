import { useEffect, useMemo, useState } from "react";
import { CalendarDays, ChevronDown } from "lucide-react";
import { hour, meetingSummary, meetingWindow, schedule, timeline, type Schedule } from "../lib/meetings";

function Timeline({ data, now }: { data: Schedule; now: number }) {
  const { visible, from, to, ticks } = useMemo(() => timeline(data), [data]);
  const position = (duration: number) => `${100 * duration / (to - from)}%`;
  return <>
    {data.allDay.length > 0 && <div aria-label="All-day meetings" role="group" className="mb-3 border-b border-edge pb-2">
      <p className="mb-1 text-xs font-semibold text-muted">All day</p>
      <ul className="space-y-1 text-sm">{data.allDay.map(m => <li key={m.id} className="[overflow-wrap:anywhere]">{m.title}</li>)}</ul>
    </div>}
    <div className="relative ml-11 my-3" aria-label="Today's timeline" role="group" style={{ height: (to - from) / hour * 52 }}>
      {ticks.map(t => <div key={t} className="absolute inset-x-0 border-t border-edge" style={{ top: position(t - from) }}>
        <span className="absolute right-full mr-2 -translate-y-1/2 whitespace-nowrap text-[10px] tabular text-muted">{data.window.hourLabel(t)}</span>
      </div>)}
      {visible.map(m => {
        const range = `${data.window.time(m.start)} – ${data.window.time(m.end)}`;
        return <div key={m.id} className="absolute pr-0.5 pb-px" style={{
          top: position(m.start - from), height: position(m.end - m.start),
          left: `${100 * m.col / m.cols}%`, width: `${100 / m.cols}%`,
        }}>
          <div title={m.title + " · " + range} className="h-full overflow-hidden rounded border-l-2 border-accent bg-accent/10 px-1.5 text-xs leading-3">
            <p className="truncate font-semibold">{m.title}</p>
            <p className="text-[10px] tabular text-muted">{range}</p>
          </div>
        </div>;
      })}
      {now >= from && now < to && <div role="img" aria-label="Current time" className="pointer-events-none absolute inset-x-0 border-t border-accent"
        style={{ top: position(now - from) }}><span className="absolute -left-1 -top-1 size-2 rounded-full bg-accent" /></div>}
    </div>
  </>;
}

export default function MeetingsCard({ onTimeZone }: { onTimeZone: (zone: string) => void }) {
  const [expanded, setExpanded] = useState(false);
  const [data, setData] = useState<Schedule | null>(null);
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
        onTimeZone(reference.tz);
        const bounds = new URLSearchParams({
          start: new Date(range.days[0]).toISOString(), end: new Date(range.days[8]).toISOString(),
        });
        const response = await fetch("/api/meetings?" + bounds, options);
        if (!response.ok) throw new Error();
        const result = schedule(range, await response.json());
        if (!controller.signal.aborted) {
          setData(result);
          setNow(Date.now());
          setFailed(false);
          const untilReset = range.days[1] - Date.now();
          rollover = window.setTimeout(refresh, untilReset > 0 ? untilReset : 60_000);
        }
      } catch {
        if (!controller.signal.aborted) { setFailed(true); setData(null); }
      }
    }
    void refresh();
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    window.addEventListener("focus", refresh);
    return () => {
      active.abort();
      clearTimeout(rollover);
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [onTimeZone]);

  const message = failed ? "Meetings unavailable" : "Loading meetings…";
  return <section aria-labelledby="meetings-title" className="well min-w-0">
    <h2 aria-labelledby="meetings-title" className="text-lg font-semibold">
      <button type="button" aria-expanded={expanded} aria-controls="meetings-details" onClick={() => setExpanded(open => !open)}
        className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left">
        <CalendarDays size={18} className="shrink-0" aria-hidden /><span id="meetings-title">Meetings</span>
        <span className="min-w-0 flex-1 truncate text-xs font-normal text-muted sm:text-sm">{!expanded && (data ? meetingSummary(data, now) : message)}</span>
        <ChevronDown size={16} aria-hidden className={expanded ? "shrink-0 rotate-180" : "shrink-0"} />
      </button>
    </h2>
    <div id="meetings-details" hidden={!expanded} className="px-3 pb-3">
      {expanded && (data ? <Timeline data={data} now={now} /> : <p role="status" className="text-sm text-muted">{message}</p>)}
    </div>
  </section>;
}
