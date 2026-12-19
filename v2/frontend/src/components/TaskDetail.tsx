import { useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, Pencil, Sun } from "lucide-react";
import { canParent, request, statuses, type Task } from "../lib/tasks";
import { isOpenProject, type Project } from "../lib/projects";
import { composing } from "../lib/taskKeyboard";
import { AttributionFields } from "./TaskAttribution";
import BlocksEditor from "./BlocksEditor";
import TaskHistory from "./TaskHistory";

interface Props {
  task?: Task;
  tasks: Task[];
  projects: Project[];
  onChange: (task: Task) => void;
  onAdd: (task: Task) => void;
  close: () => void;
}

export default function TaskDetail({ task, tasks, projects, onChange, onAdd, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const focus = new URLSearchParams(location.search).get("focus");
  const [editing, setEditing] = useState<"title" | "notes" | null>(focus === "title" ? "title" : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const subtask = useRef<HTMLInputElement>(null);
  const blocks = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState("");

  useLayoutEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    if (focus === "subtask") subtask.current?.focus();
    if (focus === "blocks") blocks.current?.focus();
    if (focus === "title") panel.querySelector<HTMLInputElement>("input[name=title]")?.focus();
    return () => panel.close();
  }, [focus]);

  async function change(body: object, id = task!.id) {
    setBusy(true);
    setError("");
    try {
      onChange(await request<Task>(`/${id}`, "PATCH", body));
      setRevision(value => value + 1);
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally { setBusy(false); }
  }

  function editor(field: "title" | "notes") {
    if (!task) return null;
    const props = { name: field, defaultValue: task[field], autoFocus: true, disabled: busy, className: "field w-full" };
    return <form className="flex-1 space-y-2" onSubmit={async event => {
      event.preventDefault();
      const value = String(new FormData(event.currentTarget).get(field));
      if (field === "title" && !value.trim()) return;
      if (await change({ [field]: value })) setEditing(null);
    }}>
      {field === "title" ? <input {...props} required aria-label="Title" /> : <textarea {...props} rows={3} aria-label="Notes" />}
      <div className="flex gap-2">
        <button className="btn btn-primary btn-sm" disabled={busy}>Save</button>
        <button type="button" className="btn btn-quiet btn-sm" disabled={busy} onClick={() => setEditing(null)}>Cancel</button>
      </div>
    </form>;
  }

  const children = tasks.filter(child => child.parent_id === task?.id);
  const completed = children.filter(child => child.status === "done").length;
  const parent = tasks.find(candidate => candidate.id === task?.parent_id);
  return <dialog ref={dialog} className="task-detail" aria-label={task?.title ?? "Task not found"}
    onCancel={event => {
      event.preventDefault();
      if (busy) return;
      if (editing) setEditing(null);
      else close();
    }}
    onKeyDown={event => { if (event.key === "Escape" && composing(event.nativeEvent)) event.preventDefault(); }}
    onClick={event => {
      if (event.target === dialog.current && event.clientX < event.currentTarget.getBoundingClientRect().left && !busy) close();
    }}>
    <div className="sticky top-0 z-10 border-b border-edge bg-panel px-4 py-2 sm:px-6">
      <button className="btn btn-quiet btn-sm -ml-2" onClick={close} disabled={busy}><ArrowLeft size={16} /> Back</button>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    </div>
    {!task ? <h1 className="page-title p-6">Task not found</h1> :
      <div className="space-y-6 p-4 sm:p-6">
        <header className="space-y-4">
          {parent && <a data-app-link href={`/tasks/${parent.id}`} className="text-sm text-muted [overflow-wrap:anywhere]">Subtask of {parent.title}</a>}
          <div className="flex items-start gap-2">
            <label className="-ml-2 grid size-11 shrink-0 place-items-center">
              <input type="checkbox" className="size-5 cursor-pointer" aria-label={`${task.status === "done" ? "Reopen" : "Complete"} ${task.title}`}
                checked={task.status === "done"} disabled={busy || task.status === "cancelled"}
                onChange={() => void change({ status: task.status === "done" ? "todo" : "done" })} />
            </label>
            {editing === "title" ? editor("title") : <>
              <h1 className="page-title min-w-0 flex-1 pt-1.5 [overflow-wrap:anywhere]">{task.title}</h1>
              <button className="btn btn-icon btn-quiet" aria-label="Edit title" disabled={!!editing} onClick={() => setEditing("title")}><Pencil size={16} /></button>
            </>}
          </div>
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)_auto] items-end gap-2">
            <label className="eyebrow">Status
              <select className="field field-sm mt-1 w-full truncate" value={task.status} disabled={busy} onChange={e => void change({ status: e.target.value })}>
                {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <label className="eyebrow">Project
              <select className="field field-sm mt-1 w-full truncate" value={task.project_id ?? ""} disabled={busy}
                onChange={e => void change({ project_id: Number(e.target.value) || null })}>
                <option value="">No project</option>
                {projects.filter(p => isOpenProject(p) || p.id === task.project_id).map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
              </select>
            </label>
            <button className="btn btn-ghost btn-sm aria-pressed:text-accent" aria-pressed={task.is_today} disabled={busy}
              onClick={() => void change({ today: !task.is_today })}><Sun size={15} />Today</button>
          </div>
          {editing === "notes" ? editor("notes") : <button className="block w-full whitespace-pre-wrap text-left text-sm text-muted [overflow-wrap:anywhere]"
            aria-label="Edit notes" disabled={!!editing} onClick={() => setEditing("notes")}>{task.notes || "Add a description…"} <Pencil className="ml-1 inline" size={13} /></button>}
        </header>
        <section aria-label="Subtasks">
          <div className="mb-2 flex items-center gap-3">
            <h2 className="section-title">Subtasks</h2>
            <span className="tag">{completed}/{children.length} done</span>
            {!!children.length && <progress aria-label="Subtask progress" className="ml-auto h-1.5 w-24" value={completed} max={children.length} />}
          </div>
          <ul className="divide-y divide-edge">{children.map(child => <li key={child.id} className="flex items-center">
            <label className="-ml-3 grid size-11 shrink-0 place-items-center">
              <input type="checkbox" className="size-4 cursor-pointer" aria-label={`${child.status === "done" ? "Reopen" : "Complete"} ${child.title}`}
                checked={child.status === "done"} disabled={busy || child.status === "cancelled"}
                onChange={() => void change({ status: child.status === "done" ? "todo" : "done" }, child.id)} />
            </label>
            <a data-app-link className="flex min-h-11 min-w-0 flex-1 items-center justify-between gap-2" href={`/tasks/${child.id}`}>
              <span className={`[overflow-wrap:anywhere] ${child.status === "done" || child.status === "cancelled" ? "text-muted line-through" : ""}`}>{child.title}</span>
              <ChevronRight size={15} className="shrink-0 text-muted" />
            </a>
          </li>)}</ul>
          <form className="mt-2 flex gap-2" onSubmit={async event => {
            event.preventDefault();
            if (busy || !draft.trim()) return;
            setBusy(true); setError("");
            try {
              onAdd(await request<Task>("", "POST", { title: draft.trim(), parent_id: task.id }));
              setDraft("");
              requestAnimationFrame(() => subtask.current?.focus());
            } catch (err) { setError((err as Error).message); }
            finally { setBusy(false); }
          }}>
            <input ref={subtask} className="field min-w-0 flex-1" aria-label={`New subtask for ${task.title}`} placeholder="Add a subtask…"
              value={draft} disabled={busy} onChange={e => setDraft(e.target.value)} />
            <button className="btn btn-ghost" disabled={busy || !draft.trim()}>Add subtask</button>
          </form>
        </section>
        <div tabIndex={-1} ref={blocks}><BlocksEditor owner="tasks" id={task.id} onChange={() => setRevision(value => value + 1)} /></div>
        <div className="divide-y divide-edge border-y border-edge">
          <details>
            <summary className="cursor-pointer py-3 font-medium">Parent task</summary>
            <select aria-label="Parent" className="field mb-4 w-full truncate" disabled={busy} value={task.parent_id ?? ""}
              onChange={event => void change({ parent_id: Number(event.target.value) || null })}>
              <option value="">No parent</option>
              {tasks.filter(candidate => canParent(candidate, task.id, tasks)).map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.title}</option>)}
            </select>
          </details>
          <details>
            <summary className="cursor-pointer py-3 font-medium">Bot attribution</summary>
            <form className="space-y-3 pb-4" onSubmit={event => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              void change({ agent: data.get("agent") || null, model: data.get("model") || null });
            }}>
              <AttributionFields task={task} busy={busy} />
              <button className="btn btn-primary btn-sm" disabled={busy}>Save</button>
            </form>
          </details>
          <details onToggle={event => setHistoryOpen(event.currentTarget.open)}>
            <summary className="cursor-pointer py-3 font-medium">History</summary>
            {historyOpen && <TaskHistory task={task} revision={revision} hideHeading />}
          </details>
        </div>
      </div>}
  </dialog>;
}
