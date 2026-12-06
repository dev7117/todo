import type { Digest, Snapshot } from "../lib/briefing";
import BriefingSections from "./BriefingSections";

function Edition({ digest }: { digest: Digest }) {
  const { edition, sources } = digest;
  return <section aria-labelledby="today-briefing">
    {digest.decisions.feed === "missing" && <p className="mt-2 text-sm">Sage’s list didn’t arrive.</p>}
    {!!sources.missing.length && <p className="mt-2 text-sm">Missing sources: {sources.missing.join(", ")}</p>}
    {!!sources.invalid.length && <p className="mt-2 text-sm">Invalid sources: {sources.invalid.join(", ")}</p>}
    {!edition ? <p className="well mt-3 p-4">No briefing yet.</p> : <>
      <BriefingSections digest={digest} />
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
  return <aside aria-label="Briefing news" className="mt-8 min-w-0 [overflow-wrap:anywhere] lg:contents">
    {digest && <header className="mb-3 lg:col-start-2 lg:row-start-1">
      <h2 id="today-briefing" className="text-xl font-semibold">Briefing</h2>
      {digest.edition && <p className="mt-1 text-sm text-muted">Edition of <time dateTime={digest.edition.date}>{digest.edition.date}</time></p>}
    </header>}
    <div className="min-w-0 space-y-4 lg:col-start-2 lg:row-start-3">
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
    </div>
  </aside>;
}
