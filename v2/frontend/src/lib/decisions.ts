import { useCallback, useEffect, useRef, useState } from "react";

export type DecisionAction = "move_forward" | "request_changes" | "drop";
export type Delivery = "delivered" | "not_configured" | "failed";
export interface Answer { action: DecisionAction; note: string | null; delivery: Delivery; recorded_at: string; message: string }
export interface DecisionImage { url: string; label: string | null }
export interface Decision {
  id: string;
  key: string;
  title: string;
  link: string | null;
  waiting_since: string | null;
  days_waiting: number | null;
  agent: string | null;
  project: string | null;
  pr_number: number | null;
  pr_url: string | null;
  before_image_url: string | null;
  after_image_url: string | null;
  images: DecisionImage[];
  answer: Answer | null;
}
export interface DecisionFeed {
  status: "ok" | "unconfigured" | "unavailable" | "stale-cache";
  feed: "received" | "missing" | "not_expected" | null;
  items: Decision[];
  truncated: boolean;
  webhook_configured: boolean;
}

export const actionLabels: Record<DecisionAction, string> = {
  move_forward: "Moved forward", request_changes: "Changes requested", drop: "Dropped",
};

/** Still waiting: never answered, or the last answer never reached the agent. */
export const isWaiting = (decision: Decision) => !decision.answer || decision.answer.delivery === "failed";

export function waitingLabel(decision: Decision) {
  const days = decision.days_waiting;
  if (days === null) return "Wait unknown";
  if (days === 0) return "Today";
  return `${days} ${days === 1 ? "day" : "days"} waiting`;
}

/** Oldest waiting first, answered decisions after them. */
export function ordered(items: Decision[]) {
  return [...items].sort((a, b) => {
    const waiting = Number(isWaiting(b)) - Number(isWaiting(a));
    if (waiting) return waiting;
    if (a.waiting_since === null) return b.waiting_since === null ? 0 : 1;
    return b.waiting_since === null ? -1 : a.waiting_since.localeCompare(b.waiting_since);
  });
}

function valid(body: unknown): body is DecisionFeed {
  return !!body && typeof body === "object" && Array.isArray((body as DecisionFeed).items);
}

export function useDecisions() {
  const [feed, setFeed] = useState<DecisionFeed | null>(null);
  const [failed, setFailed] = useState(false);
  const active = useRef<AbortController>();
  const load = useCallback(async () => {
    active.current?.abort();
    const controller = active.current = new AbortController();
    try {
      const response = await fetch("/api/decisions", { signal: controller.signal, cache: "no-store" });
      if (!response.ok) throw new Error();
      const body: unknown = await response.json();
      if (!valid(body)) throw new Error();
      if (!controller.signal.aborted) { setFeed(body); setFailed(false); }
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    }
  }, []);
  useEffect(() => {
    void load();
    const refresh = () => { void load(); };
    window.addEventListener("focus", refresh);
    return () => { active.current?.abort(); window.removeEventListener("focus", refresh); };
  }, [load]);

  /** Records an answer and keeps the card's state in step with the server's. */
  const answer = useCallback(async (id: string, action: DecisionAction, note?: string): Promise<Answer> => {
    const response = await fetch(`/api/decisions/${encodeURIComponent(id)}/action`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(note ? { action, note } : { action }),
    });
    let body: Partial<Answer> | null = null;
    try { body = await response.json(); } catch { /* handled below */ }
    if (!body || !body.delivery || !body.action) {
      throw new Error(response.status === 404 ? "This decision is no longer in the feed." : "Couldn’t record that. Try again.");
    }
    const result = body as Answer;
    setFeed(current => current && { ...current, items: current.items.map(item => item.id === id ? { ...item, answer: result } : item) });
    return result;
  }, []);

  const waiting = feed?.items.filter(isWaiting).length ?? 0;
  return { feed, failed, waiting, reload: load, answer };
}

export type Decisions = ReturnType<typeof useDecisions>;
