import { useState, type ReactNode } from "react";
import { useBriefing, type Digest } from "../lib/briefing";
import { ChevronDown, ListChecks } from "lucide-react";
import { useCompact } from "../lib/useCompact";
import AlarmCard from "./AlarmCard";
import MeetingsCard from "./MeetingsCard";
import BriefingNews from "./BriefingNews";
import Title from "./BriefingTitle";

function Decisions({ decisions }: { decisions: Digest["decisions"] }) {
  const compact = useCompact();
  const [expanded, setExpanded] = useState(false);
  if (!decisions.items.length) return null;
  const sorted = [...decisions.items].sort((a, b) => {
    if (a.waiting_since === null) return b.waiting_since === null ? 0 : 1;
    return b.waiting_since === null ? -1 : a.waiting_since.localeCompare(b.waiting_since);
  });
  return <section className="mb-1 [overflow-wrap:anywhere] lg:mb-6" aria-labelledby="today-decisions">
    {compact ? <h2 id="today-decisions">
      <button className="well flex min-h-11 w-full items-center gap-2 px-3 text-left font-semibold" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>
        <ListChecks size={18} /> Decisions
        <span className="flex-1 text-xs font-normal text-muted">{sorted.length}{decisions.truncated && "+"} waiting on you</span>
        <ChevronDown size={16} className={expanded ? "rotate-180" : ""} />
      </button>
    </h2> : <h2 id="today-decisions" className="mb-3 text-xl font-semibold">Waiting on your yes</h2>}
    {(!compact || expanded) && <>
    <ul className="well divide-y divide-edge">{sorted.map(d =>
      <li key={d.id} className="flex items-baseline justify-between gap-3 px-4 py-2.5">
        <Title item={d} /><span className="shrink-0 text-sm tabular text-muted">
          {d.days_waiting === null ? "Wait unknown" : `${d.days_waiting} ${d.days_waiting === 1 ? "day" : "days"} waiting`}
        </span>
      </li>)}</ul>
    {decisions.truncated && <p className="mt-2 text-sm text-muted">More not shown.</p>}
    </>}
  </section>;
}

export default function TodayDashboard({ children, heading, quickAdd }: { children: ReactNode; heading: ReactNode; quickAdd: ReactNode }) {
  const compact = useCompact();
  const [timeZone, setTimeZone] = useState<string>();
  const { snapshot, refreshFailed } = useBriefing();
  // The heading sizes row one; reserve a collapsed card + gap below its baseline
  // for Briefing. Either expanded card can grow row two independently of tasks.
  return <div className="grid items-start gap-x-8 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] lg:grid-rows-[fit-content(0)_auto_3.375rem_1fr]">
    <div className="min-w-0 lg:col-start-1 lg:row-start-1">{heading}{compact && quickAdd}</div>
    <div className="today-cards mb-2 min-w-0 space-y-2 lg:mb-6 lg:col-start-2 lg:row-span-3 lg:row-start-1">
      <AlarmCard timeZone={timeZone} />
      <MeetingsCard onTimeZone={setTimeZone} />
    </div>
    <div className="min-w-0 lg:col-start-1 lg:row-start-2 lg:row-span-3">
      {!compact && quickAdd}
      {snapshot?.payload && <Decisions decisions={snapshot.payload.decisions} />}
      {children}
    </div>
    <BriefingNews snapshot={snapshot} refreshFailed={refreshFailed} />
  </div>;
}
