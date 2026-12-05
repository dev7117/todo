import { type FormEvent, useEffect, useRef, useState } from "react";
import { composing, useKeyboardRow } from "../lib/taskKeyboard";
import BlocksEditor from "./BlocksEditor";
import type { Block } from "../lib/blocks";
import type { Project } from "../lib/projects";
import { canParent, type HistoryEntry, request, statuses, type Status, type Task } from "../lib/tasks";

const glyphs: Record<Status, string> = {
  inbox: "▣", todo: "○", in_progress: "◐", waiting: "◷", done: "●", cancelled: "⊘",
};

function historyValue(entry: HistoryEntry, value: string | null) {
  if (entry.field === "blocks") {
    try {
      const blocks = JSON.parse(value ?? "[]") as Block[];
      return blocks.length ? blocks.map((block) => `${block.kind === "note" ? "Note" : block.done ? "Checked" : "Unchecked"}: ${block.body}`).join("; ") : "No blocks";
    } catch { return "Blocks updated"; }
  }
  if (entry.field === "status") return statuses[value as Status] ?? value;
  if (entry.field === "project_id") return value === null ? "No project" : `Project #${value}`;
  if (entry.field === "parent_id") return value === null ? "No parent" : `Task #${value}`;
  return value || "Empty";
}

export default function TaskRow({ task, tasks, projects, depth, onChange, onAdd, initiallyOpen = false }: {
  task: Task; tasks: Task[]; projects: Project[]; depth: number; initiallyOpen?: boolean;
  onChange: (task: Task) => void; onAdd: (task: Task) => void;
}) {
  const [showBlocks, setShowBlocks] = useState(initiallyOpen);
  const [editing, setEditing] = useState(initiallyOpen);
  const [title, setTitle] = useState(task.title);
  const [notes, setNotes] = useState(task.notes);
  const [parentId, setParentId] = useState(task.parent_id?.toString() ?? "");
  const [subtask, setSubtask] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [history, setHistory] = useState<HistoryEntry[] | null>(null);
  const [historyError, setHistoryError] = useState("");
  const [historyRetry, setHistoryRetry] = useState(0);
  const [selected, setSelected] = useState(false);
  const detailFocus = initiallyOpen ? new URLSearchParams(location.search).get("focus") : null;
  const titleInput = useRef<HTMLInputElement>(null);
  const blocksButton = useRef<HTMLButtonElement>(null);
  const editButton = useKeyboardRow({
    task, selected, select: setSelected, edit: openEditor,
    blocks: () => { setShowBlocks(true); blocksButton.current?.focus(); },
  });
  const subtaskInput = useRef<HTMLInputElement>(null);
  const parent = tasks.find((candidate) => candidate.id === task.parent_id);

  useEffect(() => {
    if (!editing) return;
    let live = true;
    setHistory(null);
    setHistoryError("");
    request<HistoryEntry[]>(`/${task.id}/history`)
      .then((entries) => { if (live) setHistory(entries); })
      .catch(() => { if (live) setHistoryError("Could not load history."); });
    return () => { live = false; };
  }, [editing, task.id, task.updated_at, historyRetry]);

  function openEditor(subtask = false) {
    if (!editing) {
      setTitle(task.title); setNotes(task.notes); setParentId(task.parent_id?.toString() ?? "");
      setError(""); setEditing(true);
      if (subtask) requestAnimationFrame(() => subtaskInput.current?.focus());
    } else (subtask ? subtaskInput : titleInput).current?.focus();
  }

  function closeEditor() {
    editButton.current?.focus();
    setEditing(false);
  }

  async function change(body: object) {
    setBusy(true);
    setError("");
    try { onChange(await request<Task>(`/${task.id}`, "PATCH", body)); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || !title.trim()) return;
    await change({ title, notes, parent_id: parentId ? Number(parentId) : null });
  }

  async function addSubtask(event: FormEvent) {
    event.preventDefault();
    if (busy || !subtask.trim()) return;
    setBusy(true);
    setError("");
    try {
      onAdd(await request<Task>("", "POST", { title: subtask, parent_id: task.id }));
      setSubtask("");
    } catch (error) { setError((error as Error).message); }
    finally {
      setBusy(false);
      requestAnimationFrame(() => subtaskInput.current?.focus());
    }
  }

  return (
    <li data-task-id={task.id} className={`keyboard-row border-b border-edge last:border-b-0 ${selected ? "bg-accent/10" : ""}`} style={{ paddingLeft: Math.min(depth, 4) * 16 }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || composing(event.nativeEvent) || busy || event.target instanceof HTMLSelectElement) return;
        if (editing) closeEditor();
        else if (showBlocks) { blocksButton.current?.focus(); setShowBlocks(false); }
        else return;
        event.stopPropagation();
      }}>
      <div className="flex flex-wrap items-start gap-3 p-4">
        <input type="checkbox" className="mt-1 h-4 w-4 shrink-0 cursor-pointer"
          aria-label={`${task.status === "cancelled" ? "Cancelled" : task.status === "done" ? "Reopen" : "Complete"} ${task.title}`}
          checked={task.status === "done"} disabled={busy || editing || task.status === "cancelled"}
          onChange={() => void change({ status: task.status === "done" ? "todo" : "done" })} />
        <button ref={editButton} type="button" className="min-w-0 flex-1 text-left [overflow-wrap:anywhere]"
          aria-label={`Edit ${task.title}${selected ? ", selected" : ""}`} aria-describedby={`task-status-${task.id}`} aria-expanded={editing} disabled={busy}
          onClick={() => {
            if (editing) { closeEditor(); return; }
            openEditor();
          }}>
          <span className="mr-2 text-muted"><span aria-hidden="true">{glyphs[task.status]}</span><span id={`task-status-${task.id}`} className="sr-only">Status: {statuses[task.status]}. </span></span>
          {selected && <span className="tag tag-accent mr-2">Selected</span>}
          <span className={task.status === "done" || task.status === "cancelled" ? "text-muted line-through" : "font-medium"}>
            {task.title}
          </span>
          {parent && <span className="mt-1 block text-xs text-muted">Subtask of {parent.title}</span>}
          {task.notes && !editing && <span className="mt-1 block whitespace-pre-wrap text-sm text-muted">{task.notes}</span>}
        </button>
        <select aria-label={`Status for ${task.title}`} className="field field-sm max-w-full" value={task.status}
          disabled={busy || editing} onChange={(event) => void change({ status: event.target.value })}>
          {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </div>
      <div className="flex min-w-0 items-center gap-2 px-4 pb-3">
        <label htmlFor={`project-${task.id}`} className="eyebrow shrink-0">Project</label>
        <select id={`project-${task.id}`} aria-label={`Project for ${task.title}`}
          className="field field-sm min-w-0 max-w-full flex-1 sm:max-w-xs" value={task.project_id ?? ""}
          disabled={busy || editing} onChange={(event) => void change({ project_id: event.target.value ? Number(event.target.value) : null })}>
          <option value="">No project</option>
          {projects.map((project) => <option key={project.id} value={project.id}>{project.title}</option>)}
        </select>
      </div>
      <div className="flex flex-wrap gap-2 px-4 pb-3">
        <button className={`btn btn-sm ${task.is_today ? "btn-ghost" : "btn-quiet"}`}
          aria-label={`Today for ${task.title}`} aria-pressed={task.is_today} disabled={busy}
          onClick={() => void change({ today: !task.is_today })}>
          {task.is_today ? "On Today" : "Add to Today"}
        </button>
        <button autoFocus={detailFocus === "blocks"} ref={blocksButton} className="btn btn-quiet btn-sm" aria-expanded={showBlocks} onClick={() => setShowBlocks(!showBlocks)}>
          {showBlocks ? "Hide notes & checklist" : "Notes & checklist"}
        </button>
      </div>
      {showBlocks && <div className="px-4 pb-5"><BlocksEditor owner="tasks" id={task.id}
        onChange={() => setHistoryRetry((value) => value + 1)} /></div>}
      {editing && (
        <div className="space-y-4 px-4 pb-4">
          <form className="space-y-3" onSubmit={save}>
            <label className="block">
              <span className="eyebrow mb-1 block">Title</span>
              <input ref={titleInput} autoFocus={!detailFocus} required className="field w-full" value={title} disabled={busy}
                onChange={(event) => setTitle(event.target.value)} />
            </label>
            <label className="block">
              <span className="eyebrow mb-1 block">Notes</span>
              <textarea className="field w-full resize-y" rows={2} value={notes} disabled={busy}
                onChange={(event) => setNotes(event.target.value)} />
            </label>
            <label className="block">
              <span className="eyebrow mb-1 block">Parent task</span>
              <select className="field w-full" value={parentId} disabled={busy}
                onChange={(event) => setParentId(event.target.value)}>
                <option value="">No parent</option>
                {tasks.filter((candidate) => canParent(candidate, task.id, tasks)).map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>{candidate.title}</option>
                ))}
              </select>
            </label>
            <div className="flex gap-2">
              <button className="btn btn-primary btn-sm" disabled={busy || !title.trim()}>Save</button>
              <button type="button" className="btn btn-quiet btn-sm" disabled={busy} onClick={closeEditor}>Close</button>
            </div>
          </form>
          <form className="flex gap-2" onSubmit={addSubtask}>
            <input autoFocus={detailFocus === "subtask"} ref={subtaskInput} className="field min-w-0 flex-1" aria-label={`New subtask for ${task.title}`}
              placeholder="Add a subtask…" required value={subtask} disabled={busy}
              onChange={(event) => setSubtask(event.target.value)} />
            <button className="btn btn-ghost" disabled={busy || !subtask.trim()}>Add subtask</button>
          </form>
          <section aria-label={`History for ${task.title}`} className="border-t border-edge pt-4">
            <h3 className="section-title mb-2">History</h3>
            {historyError ? <div role="alert" className="text-sm text-danger">{historyError}
              <button className="btn btn-quiet btn-sm" onClick={() => setHistoryRetry((value) => value + 1)}>Retry</button>
            </div> : history === null ? <p role="status" className="text-sm text-muted">Loading history…</p> :
              history.length === 0 ? <p className="text-sm text-muted">No changes recorded yet.</p> : (
                <ol className="space-y-2 text-sm">
                  {history.map((entry) => <li key={entry.id} className="[overflow-wrap:anywhere]">
                    <time dateTime={entry.timestamp} className="mr-2 text-xs text-muted">{new Date(entry.timestamp).toLocaleString()}</time>
                    {entry.field === "create" ? "Created task" : <span>
                      {entry.field === "today_on" ? "Today" : entry.field === "project_id" ? "Project" : entry.field === "parent_id" ? "Parent" : entry.field[0].toUpperCase() + entry.field.slice(1)}:
                      {" "}{historyValue(entry, entry.old_value)} → {historyValue(entry, entry.new_value)}
                    </span>}
                  </li>)}
                </ol>
              )}
          </section>
        </div>
      )}
      {error && <p role="alert" className="px-4 pb-4 text-sm text-danger">{error}</p>}
    </li>
  );
}
