import { type FormEvent, useRef, useState } from "react";
import { Folder, Sun, X } from "lucide-react";
import type { Project } from "../lib/projects";
import { request, type Task } from "../lib/tasks";

interface Props {
  project?: Project;
  today?: boolean;
  disabled?: boolean;
  dialog?: boolean;
  onBusy?: (busy: boolean) => void;
  onAdd: (task: Task) => void;
  visible?: (task: Task) => boolean;
}

export default function TaskComposer({ project, today, disabled, dialog, onBusy, onAdd, visible }: Props) {
  const [title, setTitle] = useState("");
  const [skipProject, setSkipProject] = useState<number>();
  const [skipToday, setSkipToday] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [hidden, setHidden] = useState<Task>();
  const input = useRef<HTMLInputElement>(null);
  const target = project?.id === skipProject ? undefined : project;
  const schedule = today && !skipToday;

  async function add(event: FormEvent) {
    event.preventDefault();
    if (busy || disabled || !title.trim()) return;
    setBusy(true);
    onBusy?.(true);
    setError("");
    setHidden(undefined);
    try {
      let task = await request<Task>("", "POST", { title: title.trim(), ...(schedule ? { today: true } : {}) });
      // CreateTask accepts Today and parent only. If assignment fails, keep
      // the saved task reachable without inviting a duplicate submission.
      if (target) {
        try { task = await request<Task>(`/${task.id}`, "PATCH", { project_id: target.id }); }
        catch {
          setError("Task created, but the project could not be assigned.");
          setHidden(task);
        }
      }
      setTitle("");
      setSkipProject(undefined);
      setSkipToday(false);
      if (visible && !visible(task)) setHidden(task);
      onAdd(task);
    } catch (err) { setError((err as Error).message); }
    finally {
      setBusy(false);
      onBusy?.(false);
      requestAnimationFrame(() => input.current?.focus());
    }
  }

  return <form className="composer mb-3 lg:mb-6" onSubmit={add}>
    <div className="flex flex-wrap items-center gap-x-2">
      <input ref={input} className="field min-w-0 flex-1" aria-label={dialog ? "Task title" : "New task"}
        placeholder={schedule ? "Add a task for today…" : "Add a task…"} required value={title}
        disabled={busy || disabled} onChange={event => setTitle(event.target.value)} />
      {(target || schedule) && <div className="order-last flex w-full min-w-0 items-center gap-2 lg:order-none lg:w-auto lg:max-w-[45%]">
        {target && <button type="button" aria-label={`Remove ${target.title} from Quick Add`} disabled={busy}
          className="min-w-0" onClick={() => setSkipProject(target.id)}>
          <span className="tag"><Folder size={12} /><span className="truncate">{target.title}</span><X size={12} /></span>
        </button>}
        {schedule && <button type="button" aria-label="Remove Today from Quick Add" disabled={busy}
          className="shrink-0" onClick={() => setSkipToday(true)}><span className="tag tag-accent"><Sun size={12} />Today<X size={12} /></span></button>}
      </div>}
      <button className="btn btn-primary" disabled={busy || disabled || !title.trim()}>{dialog ? "Add task" : "Add"}</button>
    </div>
    {(error || hidden) && <div role={error ? "alert" : "status"} className="mt-2 text-sm">
      {error || "Task created outside this view."} {hidden && <a data-app-link className="font-medium text-accent underline" href={`/tasks/${hidden.id}`}>View task</a>}
    </div>}
  </form>;
}
