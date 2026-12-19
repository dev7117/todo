import { useEffect, useState } from "react";
import type { Block } from "../lib/blocks";
import { type HistoryEntry, request, statuses, type Status, type Task } from "../lib/tasks";

function historyValue(entry: HistoryEntry, value: string | null) {
  if (entry.field === "blocks") {
    try {
      const blocks = JSON.parse(value ?? "[]") as Block[];
      return blocks.length ? blocks.map((block) => `${block.kind === "note" ? "Note" : block.done ? "Checked" : "Unchecked"}: ${block.body}`).join("; ") : "No blocks";
    } catch { return "Blocks updated"; }
  }
  if (entry.field === "status") return value === "inbox" ? "Inbox" : statuses[value as Status] ?? value;
  if (entry.field === "project_id") return value === null ? "No project" : `Project #${value}`;
  if (entry.field === "parent_id") return value === null ? "No parent" : `Task #${value}`;
  return value || "Empty";
}

export default function TaskHistory({ task, revision, hideHeading }: { task: Task; revision: number; hideHeading?: boolean }) {
  const [history, setHistory] = useState<HistoryEntry[] | null>(null);
  const [historyError, setHistoryError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    setHistory(null);
    setHistoryError("");
    request<HistoryEntry[]>(`/${task.id}/history`)
      .then((entries) => { if (live) setHistory(entries); })
      .catch(() => { if (live) setHistoryError("Could not load history."); });
    return () => { live = false; };
  }, [task.id, task.updated_at, revision, retry]);

  return (
    <section aria-label={`History for ${task.title}`} className="border-t border-edge pt-4">
      {!hideHeading && <h3 className="section-title mb-2">History</h3>}
      {historyError ? <div role="alert" className="text-sm text-danger">{historyError}
        <button className="btn btn-quiet btn-sm" onClick={() => setRetry((value) => value + 1)}>Retry</button>
      </div> : history === null ? <p role="status" className="text-sm text-muted">Loading history…</p> :
        history.length === 0 ? <p className="text-sm text-muted">No changes recorded yet.</p> : (
          <ol className="space-y-2 text-sm">
            {history.map((entry) => <li key={entry.id} className="[overflow-wrap:anywhere]">
              <time dateTime={entry.timestamp} className="mr-2 text-xs text-muted">{new Date(entry.timestamp).toLocaleString()}</time>
              {entry.field === "create" ? "Created task" : <span>
                {entry.field === "agent" ? "Bot" : entry.field === "today_on" ? "Today" : entry.field === "project_id" ? "Project" : entry.field === "parent_id" ? "Parent" : entry.field[0].toUpperCase() + entry.field.slice(1)}:
                {" "}{historyValue(entry, entry.old_value)} → {historyValue(entry, entry.new_value)}
              </span>}
            </li>)}
          </ol>
        )}
    </section>
  );
}
