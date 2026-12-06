import { useEffect, useState } from "react";

export interface Item { id: string; title: string; link: string | null }
interface Decision extends Item { key: string; waiting_since: string | null; days_waiting: number | null }
export interface Story extends Item { summary: string; sources: string[]; read: boolean; saved: boolean }
export interface Alert extends Story { topic: string }
export interface Digest {
  read_count?: number;
  edition: { date: string } | null;
  decisions: { feed: "received" | "missing" | "not_expected"; items: Decision[]; truncated: boolean };
  sources: { missing: string[]; invalid: string[] };
  alerts?: Alert[];
  alerts_truncated?: boolean;
  topics: { topic: string; label?: string | null; stories: Story[]; truncated: boolean }[];
  topics_truncated?: boolean;
}
export interface Snapshot {
  status: "ok" | "unconfigured" | "unavailable" | "stale-cache";
  age: number | null;
  payload: Digest | null;
}

export function useBriefing() {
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
  return { snapshot, refreshFailed };
}
