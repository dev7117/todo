import type { Alert, Digest, Snapshot, Story } from "../lib/briefing";
import Title from "./BriefingTitle";

const more = <p className="mt-2 text-sm text-muted">More not shown.</p>;

function StoryList({ stories }: { stories: (Story | Alert)[] }) {
  return <ul className="well divide-y divide-edge">{stories.map(s => <li key={s.id} className="p-4">
    <Title item={s} />
    <p className="mt-1 text-sm">{s.summary}</p>
    <p className="mt-2 text-xs text-muted">{["topic" in s && s.topic, ...s.sources, s.read ? "Read" : "Unread", s.saved ? "Saved" : "Unsaved"].filter(Boolean).join(" · ")}</p>
  </li>)}</ul>;
}

function Edition({ digest }: { digest: Digest }) {
  const { edition, sources } = digest;
  return <section aria-labelledby="today-briefing">
    <h2 id="today-briefing" className="text-xl font-semibold">Briefing</h2>
    {edition && <p className="mt-1 text-sm text-muted">Edition of <time dateTime={edition.date}>{edition.date}</time></p>}
    {digest.decisions.feed === "missing" && <p className="mt-2 text-sm">Sage’s list didn’t arrive.</p>}
    {!!sources.missing.length && <p className="mt-2 text-sm">Missing sources: {sources.missing.join(", ")}</p>}
    {!!sources.invalid.length && <p className="mt-2 text-sm">Invalid sources: {sources.invalid.join(", ")}</p>}
    {!edition ? <p className="well mt-3 p-4">No briefing yet.</p> : <>
      {(!!digest.alerts?.length || digest.alerts_truncated) && <section className="mt-4">
        <h3 className="mb-2 font-semibold">Alerts</h3>
        <StoryList stories={digest.alerts ?? []} />
        {digest.alerts_truncated && more}
      </section>}
      <div className="mt-5 grid gap-5">{digest.topics.map(topic =>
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

export default function BriefingNews({ snapshot, refreshFailed }: { snapshot: Snapshot | null; refreshFailed: boolean }) {
  const digest = snapshot?.payload;
  return <aside aria-label="Briefing news" className="min-w-0 space-y-4 [overflow-wrap:anywhere] lg:border-l lg:border-edge lg:pl-6">
    {refreshFailed && digest && <p role="status" className="well border-l-4 border-l-accent p-3">
      Couldn’t refresh Briefing. Showing the previous snapshot.
    </p>}
    {snapshot?.status === "stale-cache" && <p role="status" className="well border-l-4 border-l-accent p-3">
      Briefing unavailable. Showing the last good copy, fetched {ageLabel(snapshot.age ?? 0)} ago.
    </p>}
    {digest?.edition && digest.edition.date !== detroitDate.format(new Date()) && <p role="status" className="well border-l-4 border-l-accent p-3">
      Stale edition · {digest.edition.date}. Edition date differs from today in Detroit.
    </p>}
    {digest ? <Edition digest={digest} /> : <p role="status" className="text-sm text-muted">
      {!snapshot && !refreshFailed ? "Loading Briefing…" : snapshot?.status === "unconfigured" ? "Briefing not configured." : "Briefing unavailable. No cached copy yet."}
    </p>}
  </aside>;
}
