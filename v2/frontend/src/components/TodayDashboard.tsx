import { type CSSProperties, type ReactNode, useEffect, useState } from "react";
import { Check, ListChecks, Video } from "lucide-react";
import type { Decisions } from "../lib/decisions";
import { schedule } from "../lib/meetings";
import { isFinished, type Task } from "../lib/tasks";
import AlarmCard from "./AlarmCard";
import { DecisionsSection } from "./DecisionCards";
import MeetingsCard, { type MeetingSource, useMeetingSource } from "./MeetingsCard";

const minute = 60_000;

function useClock() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    // Land each update on the minute boundary so the clock never lags.
    let timer = window.setTimeout(function next() { tick(); timer = window.setTimeout(next, minute - (Date.now() % minute)); },
      minute - (Date.now() % minute));
    window.addEventListener("focus", tick);
    return () => { clearTimeout(timer); window.removeEventListener("focus", tick); };
  }, []);
  return now;
}

function Greeting({ now, timeZone, hint }: { now: number; timeZone?: string; hint: ReactNode }) {
  const hour = Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone }).format(now));
  const greeting = hour < 4 ? "Good evening" : hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  const date = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric", timeZone }).format(now);
  const clock = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true, timeZone }).format(now);
  const [time, meridiem] = clock.split(" ");
  return <header className="flex items-end justify-between gap-4">
    <div className="min-w-0">
      <h1 className="text-[1.625rem] font-semibold leading-tight tracking-[-0.045em] sm:text-[2.125rem]">{greeting}</h1>
      <p className="mt-1 text-[0.8125rem] text-muted sm:text-[0.9375rem]">{date}</p>
      {hint}
    </div>
    <p className="shrink-0 pb-0.5 text-[1.5rem] font-semibold leading-none tracking-[-0.06em] tabular sm:text-[2.375rem]" aria-label={`Current time ${clock}`}>
      {time}<small className="ml-1 text-[0.56em] font-medium tracking-[-0.015em] text-muted">{meridiem}</small>
    </p>
  </header>;
}

function relative(start: number, now: number, sameDay: boolean, weekday: string) {
  const minutes = Math.round((start - now) / minute);
  if (minutes <= 0) return "Now";
  if (minutes < 60) return `In ${minutes} min`;
  if (sameDay) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return `In ${hours} hr${rest ? ` ${rest} min` : ""}`;
  }
  return weekday;
}

function NextMeeting({ meetings }: { meetings: MeetingSource }) {
  const { source, failed, now } = meetings;
  const data = source ? schedule(source.window, source.rows) : null;
  const next = data?.timed.find(m => m.end > now);
  let chip = "";
  if (data && next) {
    const day = data.window.days.filter(start => start <= next.start).length - 1;
    const label = day === 1 ? "Tomorrow" : data.window.weekday(next.start);
    chip = next.start <= now ? "Now" : relative(next.start, now, day <= 0, label);
  }
  return <div role="group" aria-label="Next meeting" className="tile tile-blue col-span-2 md:col-span-1">
    <p className="tile-cap"><Video size={18} aria-hidden="true" className="shrink-0" />Next meeting
      {chip && <span className="tile-chip">{chip}</span>}</p>
    {data && next ? <>
      <p className="tile-value truncate" title={next.title}>{next.title}</p>
      <p className="tile-meta tabular">{data.window.time(next.start)} – {data.window.time(next.end)}</p>
    </> : <>
      <p className="tile-value text-muted">{data ? "All clear" : "—"}</p>
      <p className="tile-meta">{data ? "No upcoming meetings" : failed ? "Meetings unavailable" : "Loading meetings…"}</p>
    </>}
  </div>;
}

function localDate(stamp: number, timeZone?: string) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(stamp);
}

function TodayTasks({ tasks, now, timeZone }: { tasks: Task[] | null; now: number; timeZone?: string }) {
  const today = localDate(now, timeZone);
  const open = tasks?.filter(task => task.is_today && !isFinished(task)).length ?? 0;
  // Done today: on Today and completed since local midnight.
  const done = tasks?.filter(task => task.is_today && task.status === "done" && task.completed_at
    && localDate(Date.parse(task.completed_at), timeZone) === today).length ?? 0;
  const total = open + done;
  const percent = total ? Math.round(100 * done / total) : 0;
  return <div role="group" aria-label="Today's tasks" className="tile tile-sage">
    <p className="tile-cap"><ListChecks size={18} aria-hidden="true" className="shrink-0" />Today’s tasks</p>
    <p className="tile-value tabular">{tasks ? `${open} open` : "—"}</p>
    <p className="tile-meta tabular">{tasks ? `${done} of ${total} complete` : "Loading tasks…"}</p>
    <span className="ring absolute right-4 top-1/2 -translate-y-[38%] sm:right-5" style={{ "--progress": `${percent}%` } as CSSProperties}
      role="img" aria-label={`${percent}% of today's tasks complete`}>
      <Check size={16} aria-hidden="true" className={percent === 100 ? "" : "opacity-60"} />
    </span>
  </div>;
}

export default function TodayDashboard({ children, hint, tasks, decisions }: {
  children: ReactNode; hint: ReactNode; tasks: Task[] | null; decisions: Decisions;
}) {
  const meetings = useMeetingSource();
  const now = useClock();
  const timeZone = meetings.source?.reference.tz;
  return <div className="space-y-4 sm:space-y-5">
    <Greeting now={now} timeZone={timeZone} hint={hint} />
    <div className="glance grid grid-cols-2 items-start gap-2.5 sm:gap-3 md:grid-cols-[1.16fr_1fr_1fr] lg:gap-4">
      <NextMeeting meetings={meetings} />
      <TodayTasks tasks={tasks} now={now} timeZone={timeZone} />
      <AlarmCard timeZone={timeZone} />
    </div>
    {children}
    <div className="grid items-start gap-4 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)] lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] lg:gap-5">
      <DecisionsSection decisions={decisions} grid="xl:grid-cols-2" />
      <MeetingsCard meetings={meetings} className="md:sticky md:top-[4.75rem] md:mt-[2.625rem] lg:top-[5.25rem]" />
    </div>
  </div>;
}
