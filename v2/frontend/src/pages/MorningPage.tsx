import { useEffect, useState } from "react";
import MorningToday from "./MorningToday";

interface Item { id: string; title: string; link: string | null }
interface Decision extends Item { key: string; waiting_since: string | null; days_waiting: number | null }
interface Story extends Item { summary: string; sources: string[]; read: boolean; saved: boolean }
interface Alert extends Story { topic: string }
interface Digest {
  edition: { date: string } | null;
  decisions: { feed: "received" | "missing" | "not_expected"; items: Decision[]; truncated: boolean };
  sources: { missing: string[]; invalid: string[] };
  alerts?: Alert[];
  alerts_truncated?: boolean;
  topics: { topic: string; label?: string | null; stories: Story[]; truncated: boolean }[];
  topics_truncated?: boolean;
}
interface Snapshot {
  status: "ok" | "unconfigured" | "unavailable" | "stale-cache";
  age: number | null;
  payload: Digest | null;
}

function Title({ item }: { item: Item }) {
  try {
    if (item.link && ["http:", "https:"].includes(new URL(item.link).protocol)) {
      return <a href={item.link} className="font-medium underline decoration-edge underline-offset-4 hover:decoration-current">{item.title}</a>;
    }
  } catch { /* A title remains readable without a usable destination. */ }
  return <span className="font-medium">{item.title}</span>;
}

const more = <p className="mt-2 text-sm text-muted">More not shown.</p>;

function Decisions({ decisions }: { decisions: Digest["decisions"] }) {
  if (decisions.feed === "not_expected" && !decisions.items.length) return null;
  const sorted = [...decisions.items].sort((a, b) => {
    if (a.waiting_since === null) return b.waiting_since === null ? 0 : 1;
    return b.waiting_since === null ? -1 : a.waiting_since.localeCompare(b.waiting_since);
  });
  return <section aria-labelledby="morning-decisions">
    <h2 id="morning-decisions" className="mb-3 text-xl font-semibold">Waiting on your yes</h2>
    {decisions.feed === "missing" ? <p className="well p-4">Sage’s list didn’t arrive.</p>
      : sorted.length ? <ul className="well divide-y divide-edge">{sorted.map(d =>
        <li key={d.id} className="flex items-baseline justify-between gap-3 px-4 py-2.5">
          <Title item={d} /><span className="shrink-0 text-sm tabular text-muted">
            {d.days_waiting === null ? "Wait unknown" : `${d.days_waiting} ${d.days_waiting === 1 ? "day" : "days"} waiting`}
          </span>
        </li>)}</ul> : <p className="text-muted">No decisions waiting.</p>}
    {decisions.truncated && more}
  </section>;
}

function StoryList({ stories }: { stories: (Story | Alert)[] }) {
  return <ul className="well divide-y divide-edge">{stories.map(s => <li key={s.id} className="p-4">
    <Title item={s} />
    <p className="mt-1 text-sm">{s.summary}</p>
    <p className="mt-2 text-xs text-muted">{["topic" in s && s.topic, ...s.sources, s.read ? "Read" : "Unread", s.saved ? "Saved" : "Unsaved"].filter(Boolean).join(" · ")}</p>
  </li>)}</ul>;
}

function Edition({ digest }: { digest: Digest }) {
  const { edition, sources } = digest;
  return <section aria-labelledby="morning-briefing">
    <h2 id="morning-briefing" className="text-xl font-semibold">Briefing</h2>
    {edition && <p className="mt-1 text-sm text-muted">Edition of <time dateTime={edition.date}>{edition.date}</time></p>}
    {!!sources.missing.length && <p className="mt-2 text-sm">Missing sources: {sources.missing.join(", ")}</p>}
    {!!sources.invalid.length && <p className="mt-2 text-sm">Invalid sources: {sources.invalid.join(", ")}</p>}
    {!edition ? <p className="well mt-3 p-4">No briefing yet.</p> : <>
      {(!!digest.alerts?.length || digest.alerts_truncated) && <section className="mt-4">
        <h3 className="mb-2 font-semibold">Alerts</h3>
        <StoryList stories={digest.alerts ?? []} />
        {digest.alerts_truncated && more}
      </section>}
      <div className="mt-5 grid gap-5 sm:grid-cols-2">{digest.topics.map(topic =>
        <section key={topic.topic} aria-label={topic.label ?? topic.topic}>
          <h3 className="mb-2 font-semibold">{topic.label ?? topic.topic}</h3>
          <StoryList stories={topic.stories} />
          {topic.truncated && more}
        </section>)}</div>
      {digest.topics_truncated && <p className="mt-4 border-t border-edge pt-3 text-sm text-muted">
        <span className="font-medium">Topics</span> · <span>More not shown.</span>
      </p>}
      {!digest.alerts?.length && !digest.topics.length && <p className="text-muted">No stories in this edition.</p>}
    </>}
  </section>;
}

const detroitDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Detroit", year: "numeric", month: "2-digit", day: "2-digit" });

function ageLabel(seconds: number) {
  let value = seconds;
  let unit = "second";
  for (const [size, name] of [[86400, "day"], [3600, "hour"], [60, "minute"]] as const) {
    if (seconds >= size) {
      value = Math.floor(seconds / size);
      unit = name;
      break;
    }
  }
  return `${value} ${unit}${value === 1 ? "" : "s"}`;
}

export default function MorningPage() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  useEffect(() => {
    let controller: AbortController;
    async function load() {
      controller?.abort();
      const current = controller = new AbortController();
      try {
        const response = await fetch("/api/briefing/morning", { signal: current.signal });
        if (!response.ok) throw new Error();
        const data: Snapshot = await response.json();
        if (!current.signal.aborted) {
          setSnapshot(data);
          setRefreshFailed(false);
        }
      } catch {
        if (!current.signal.aborted) setRefreshFailed(true);
      }
    }
    void load();
    window.addEventListener("focus", load);
    return () => { controller.abort(); window.removeEventListener("focus", load); };
  }, []);
  const digest = snapshot?.payload;
  return <div className="mx-auto max-w-4xl space-y-7 [overflow-wrap:anywhere]">
    <header><h1 className="page-title">Morning</h1></header>
    {refreshFailed && digest && <p role="status" className="well border-l-4 border-l-accent p-3">
      Couldn’t refresh Briefing. Showing the previous snapshot.
    </p>}
    {snapshot?.status === "stale-cache" && <p role="status" className="well border-l-4 border-l-accent p-3">
      Briefing unavailable. Showing the last good copy, fetched {ageLabel(snapshot.age ?? 0)} ago.
    </p>}
    {digest?.edition && digest.edition.date !== detroitDate.format(new Date()) && <p role="status" className="well border-l-4 border-l-accent p-3">
      Stale edition · {digest.edition.date}. Edition date differs from today in Detroit.
    </p>}
    {digest && <Decisions decisions={digest.decisions} />}
    <MorningToday />
    {digest ? <Edition digest={digest} /> : <p role="status" className="text-sm text-muted">
      {!snapshot && !refreshFailed ? "Loading Briefing…" : snapshot?.status === "unconfigured" ? "Briefing not configured." : "Briefing unavailable. No cached copy yet."}
    </p>}
  </div>;
}
