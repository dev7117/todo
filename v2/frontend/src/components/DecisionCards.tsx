import { type FormEvent, useEffect, useRef, useState } from "react";
import { Check, CircleAlert, CornerDownRight, Expand, GitBranch, Inbox, Undo2, X } from "lucide-react";
import { actionLabels, type Decision, type DecisionAction, type Decisions, ordered, waitingLabel } from "../lib/decisions";

type Shot = { url: string; label: string; tone?: "after" };

function shots(decision: Decision, broken: Set<string>): Shot[] {
  const pair: Shot[] = [];
  if (decision.before_image_url) pair.push({ url: decision.before_image_url, label: "Before" });
  if (decision.after_image_url) pair.push({ url: decision.after_image_url, label: "After", tone: "after" });
  const list = pair.length ? pair : decision.images.slice(0, 2).map((image, i) => ({ url: image.url, label: image.label ?? `Image ${i + 1}` }));
  return list.filter(shot => !broken.has(shot.url));
}

function safeHref(url: string | null) {
  try {
    return url && ["http:", "https:"].includes(new URL(url).protocol) ? url : null;
  } catch { return null; }
}

/** A click-to-zoom view of one screenshot. Click anywhere or press Escape to close. */
export function Lightbox({ shot, title, onClose }: { shot: Shot | null; title: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (shot && !node.open) {
      node.showModal();
      node.querySelector<HTMLButtonElement>("button")?.focus();
    } else if (!shot && node.open) node.close();
  }, [shot]);
  return <dialog ref={dialog} className="lightbox" aria-label={shot ? `${shot.label}: ${title}` : "Screenshot"}
    // A late "close" event from an earlier close must not shut a dialog that has since reopened.
    onClose={() => { if (!dialog.current?.open) onClose(); }}
    onCancel={event => { event.preventDefault(); onClose(); }} onClick={onClose}>
    {shot && <div className="relative">
      <div className="mb-3 flex items-center justify-between gap-3 text-sm">
        <p className="min-w-0 truncate"><span className="font-semibold uppercase tracking-[0.09em] text-muted">{shot.label}</span>
          <span className="ml-2 text-fg">{title}</span></p>
        <button type="button" className="icon-btn" aria-label="Close screenshot" onClick={onClose}><X size={16} aria-hidden="true" /></button>
      </div>
      <img src={shot.url} alt={`${shot.label} screenshot for ${title}`} />
    </div>}
  </dialog>;
}

function Identity({ decision }: { decision: Decision }) {
  const pr = decision.pr_number ? `#${decision.pr_number}` : null;
  const prHref = safeHref(decision.pr_url);
  const where = [decision.project, pr].filter(Boolean).join(" ");
  return <div className="flex min-w-0 items-center gap-2 text-[0.8125rem] text-muted">
    <span className="emblem" aria-hidden="true"><GitBranch size={15} /></span>
    <span className="min-w-0 truncate">
      <strong className="font-semibold text-fg">{decision.agent ?? "Agent"}</strong>
      {where && <> · {prHref ? <a href={prHref} target="_blank" rel="noreferrer" className="underline decoration-edge underline-offset-4 hover:decoration-current">{where}</a> : where}</>}
    </span>
    <span className="ml-auto shrink-0 tabular text-xs">{waitingLabel(decision)}</span>
  </div>;
}

function Fallback({ decision }: { decision: Decision }) {
  const facts = [
    decision.project && ["Project", decision.project],
    decision.pr_number && ["Pull request", `#${decision.pr_number}`],
    decision.waiting_since && ["Asked", new Date(decision.waiting_since + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })],
  ].filter(Boolean) as [string, string][];
  if (!facts.length) return null;
  return <dl className="flex flex-wrap gap-x-6 gap-y-2 rounded-xl border border-edge px-3.5 py-3 text-sm" aria-label="Details">
    {facts.map(([term, value]) => <div key={term} className="min-w-0">
      <dt className="text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-muted">{term}</dt>
      <dd className="mt-0.5 [overflow-wrap:anywhere]">{value}</dd>
    </div>)}
  </dl>;
}

export function DecisionCard({ decision, answer }: { decision: Decision; answer: Decisions["answer"] }) {
  const [broken, setBroken] = useState<Set<string>>(() => new Set());
  const [zoom, setZoom] = useState<Shot | null>(null);
  const [noting, setNoting] = useState(false);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState<DecisionAction | null>(null);
  const [error, setError] = useState("");
  const [changing, setChanging] = useState(false);
  const noteInput = useRef<HTMLTextAreaElement>(null);
  const visuals = shots(decision, broken);
  const titleId = `decision-${decision.key}-title`;
  const href = safeHref(decision.link);
  const settled = !!decision.answer && decision.answer.delivery !== "failed";
  const showActions = !settled || changing;

  async function send(action: DecisionAction, text?: string) {
    setSending(action); setError("");
    try {
      await answer(decision.id, action, text?.trim() || undefined);
      setNoting(false); setNote(""); setChanging(false);
    } catch (err) { setError((err as Error).message); }
    finally { setSending(null); }
  }
  function requestChanges(event: FormEvent) {
    event.preventDefault();
    void send("request_changes", note);
  }

  return <article aria-labelledby={titleId} aria-busy={!!sending} data-answered={settled || undefined}
    className="panel panel-pad decision [overflow-wrap:anywhere]">
    <Identity decision={decision} />
    <h3 id={titleId} className="text-lg font-semibold leading-snug tracking-[-0.025em] sm:text-[1.3125rem]">
      {href ? <a href={href} target="_blank" rel="noreferrer" className="hover:underline">{decision.title}</a> : decision.title}
    </h3>
    {visuals.length ? <div className={visuals.length > 1 ? "compare" : ""}>
      {visuals.map(shot => <figure key={shot.url} className={`min-w-0 ${shot.tone === "after" ? "shot-after" : ""}`}>
        <figcaption className="shot-key"><span>{shot.label}</span><Expand size={13} aria-hidden="true" /></figcaption>
        <button type="button" className="shot" aria-label={`Expand ${shot.label.toLowerCase()} screenshot`} onClick={() => setZoom(shot)}>
          <img src={shot.url} alt={`${shot.label} screenshot for ${decision.title}`} decoding="async"
            onError={() => setBroken(current => new Set(current).add(shot.url))} />
        </button>
      </figure>)}
    </div> : <Fallback decision={decision} />}
    {decision.agent && <p className="flex items-center gap-2 text-xs text-muted sm:text-[0.8125rem]">
      <CornerDownRight size={14} aria-hidden="true" className="shrink-0" />
      <span>Approval wakes <strong className="font-medium text-fg">{decision.agent}</strong>
        {decision.pr_number ? ` to merge #${decision.pr_number}.` : "."}</span>
    </p>}
    {decision.answer && !sending && <p role="status" className={`flex items-start gap-2 text-sm ${decision.answer.delivery === "failed" ? "text-gold" : "text-sage"}`}>
      {decision.answer.delivery === "failed" ? <CircleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
        : <Check size={16} className="mt-0.5 shrink-0" aria-hidden="true" />}
      <span><span className="font-semibold">{actionLabels[decision.answer.action]}</span>
        <span className="block text-xs text-muted">{decision.answer.message}{decision.answer.note && <> · “{decision.answer.note}”</>}</span></span>
      {settled && !changing && <button type="button" className="btn btn-quiet btn-xs ml-auto" onClick={() => setChanging(true)}>
        <Undo2 size={13} aria-hidden="true" />Change</button>}
    </p>}
    {sending && <p role="status" className="text-sm text-muted">Sending…</p>}
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    {showActions && (noting ? <form className="space-y-2" onSubmit={requestChanges}>
      <label className="block text-xs font-medium text-muted" htmlFor={`${titleId}-note`}>
        What should change? <span className="font-normal">(optional)</span></label>
      <textarea id={`${titleId}-note`} ref={noteInput} className="field w-full resize-none" rows={2} maxLength={500}
        value={note} disabled={!!sending} onChange={event => setNote(event.target.value)}
        onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setNoting(false); } }} />
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn btn-change btn-sm" disabled={!!sending}>Send request</button>
        <button type="button" className="btn btn-quiet btn-sm" disabled={!!sending} onClick={() => setNoting(false)}>Cancel</button>
        <span className="ml-auto text-xs tabular text-muted">{note.length}/500</span>
      </div>
    </form> : <div className="decision-actions flex items-center gap-1.5 sm:gap-2">
      <button type="button" className="btn btn-sage" disabled={!!sending} onClick={() => void send("move_forward")}>
        <Check size={16} aria-hidden="true" className="max-[370px]:hidden" />Move forward</button>
      <button type="button" className="btn btn-change" disabled={!!sending}
        onClick={() => { setNoting(true); requestAnimationFrame(() => noteInput.current?.focus()); }}>Request changes</button>
      <button type="button" className="btn btn-quiet ml-auto" disabled={!!sending} onClick={() => void send("drop")}>Drop</button>
    </div>)}
    <Lightbox shot={zoom} title={decision.title} onClose={() => setZoom(null)} />
  </article>;
}

/** "Waiting on your yes": every decision in the feed, waiting ones first. */
export function DecisionsSection({ decisions, className = "", grid = "" }: { decisions: Decisions; className?: string; grid?: string }) {
  const { feed, failed, waiting, answer } = decisions;
  const items = feed ? ordered(feed.items) : [];
  return <section aria-labelledby="decisions-title" className={`min-w-0 ${className}`}>
    <h2 id="decisions-title" className="panel-title mb-3">
      <Inbox size={19} className="text-gold" aria-hidden="true" />Waiting on your yes
      {waiting > 0 && <span className="count-badge count-badge-gold" aria-label={`${waiting} waiting`}>{waiting}</span>}
    </h2>
    {items.length ? <div className={`grid gap-3 ${grid}`}>
      {items.map(decision => <DecisionCard key={decision.id} decision={decision} answer={answer} />)}
    </div> : <div className="panel panel-pad text-sm text-muted" role="status">
      {!feed && !failed ? "Loading decisions…" : failed ? "Decisions unavailable right now."
        : feed?.status === "unconfigured" ? "Decisions feed not configured."
        : feed?.feed === "missing" ? "Today’s decision list didn’t arrive."
        : "Nothing waiting on you."}
    </div>}
    {feed?.truncated && <p className="mt-2 text-sm text-muted">More not shown.</p>}
    {!!items.length && waiting === 0 && <p className="mt-2 text-sm text-muted">All answered.</p>}
  </section>;
}

