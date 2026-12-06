import { type FormEvent, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { flushSync } from "react-dom";
import { useTaskList } from "../lib/taskKeyboard";
import TodayDashboard from "../components/TodayDashboard";
import TaskBoard from "../components/TaskBoard";
import FromV1 from "../components/FromV1";

import { type Project, projectRequest } from "../lib/projects";
import TaskRow from "../components/TaskRow";
import { isFinished, request, statuses, type Task, taskTree } from "../lib/tasks";

const hintKey = "todo-v2-shortcut-hint-dismissed";

function ShortcutHint() {
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(hintKey) === "1");
  if (dismissed) return null;
  return <p className="mt-1 flex items-center gap-1 text-xs text-muted">
    Press ? for shortcuts, Ctrl K for commands
    <button className="btn btn-quiet btn-sm px-1" aria-label="Dismiss shortcut hint" onClick={() => {
      localStorage.setItem(hintKey, "1");
      setDismissed(true);
    }}><X size={14} aria-hidden="true" /></button>
  </p>;
}

export default function HomePage({ today = false, taskId, onFilter }: { today?: boolean; taskId?: number; onFilter?: (to: string, replace?: boolean) => void }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [title, setTitle] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const addInput = useRef<HTMLInputElement>(null);

  async function load(silent = false, saved?: Task) {
    if (!silent) setLoading(true);
    setLoadError("");
    try {
      const [allTasks, allProjects] = await Promise.all([request<Task[]>(), projectRequest<Project[]>()]);
      // Keyboard commands restore focus through the row registry after refresh returns.
      flushSync(() => { setTasks(allTasks); setProjects(allProjects); });
    } catch (error) {
      if (saved) {
        setTasks((current) => current.map((task) => task.id === saved.id ? saved : task).sort((a, b) => a.id - b.id));
        throw error;
      }
      setLoadError((error as Error).message);
    } finally { setLoading(false); }
  }
  useEffect(() => {
    void load();
    const refresh = () => { void load(true); };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);

  const board = !today && !taskId;
  useTaskList(projects, () => load(true), board);
  const filters = new URLSearchParams(window.location.search);
  const status = onFilter ? filters.get("status") : null;
  const project = onFilter ? filters.get("project") : null;
  function filter(key: string, value: string) {
    if (value) filters.set(key, value);
    else filters.delete(key);
    onFilter?.(window.location.pathname + (filters.size ? "?" + filters : ""));
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    if (busy || !title.trim()) return;
    setBusy(true);
    setError("");
    try {
      const task = await request<Task>("", "POST", { title, ...(today ? { today: true } : {}) });
      setTasks((current) => [...current, task]);
      setTitle("");
    } catch (error) { setError((error as Error).message); }
    finally {
      setBusy(false);
      requestAnimationFrame(() => addInput.current?.focus());
    }
  }

  const update = (task: Task) => {
    if (tasks.find((old) => old.id === task.id)?.project_id !== task.project_id) {
      void load(true);
    } else {
      setTasks((current) => current.map((old) => old.id === task.id ? task : old));
    }
  };
  const listTasks = board ? [] : tasks.filter((task) => taskId ? task.id === taskId : task.is_today && !isFinished(task)
    && (!status || task.status === status) && (!project || String(task.project_id ?? "none") === project));

  const append = (task: Task) => setTasks((current) => [...current, task]);
  const rows = (group: Task[]) => taskTree(group).map(({ task, depth }) => (
    <TaskRow key={task.id} task={task} tasks={tasks} projects={projects} depth={depth} initiallyOpen={!!taskId} onChange={update} onAdd={append} />
  ));

  const content = (
    <>
      {!taskId && <form className="mb-6 flex gap-2" onSubmit={add}>
        <input ref={addInput} className="field min-w-0 flex-1" aria-label="New task" placeholder={today ? "Add a task for today…" : "Add a task…"}
          required value={title} disabled={busy || loading || !!loadError} onChange={(event) => setTitle(event.target.value)} />
        <button className="btn btn-primary" disabled={busy || loading || !!loadError || !title.trim()}>Add</button>
      </form>}
      {today && onFilter && <div className="mb-4 flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2"><span className="eyebrow">Status</span>
          <select aria-label="Filter by status" className="field field-sm" value={status ?? ""} onChange={(e) => filter("status", e.target.value)}>
            <option value="">All statuses</option>
            {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
        <label className="flex items-center gap-2"><span className="eyebrow">Project</span>
          <select aria-label="Filter by project" className="field field-sm" value={project ?? ""} onChange={(e) => filter("project", e.target.value)}>
            <option value="">All projects</option><option value="none">No project</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
          </select></label>
      </div>}
      {error && <p role="alert" className="mb-4 text-sm text-danger">{error}</p>}
      {loading ? <p role="status" className="text-muted">Loading tasks…</p> : loadError ? (
        <div role="alert" className="well p-4">
          <p className="mb-2 text-danger">{loadError}</p>
          <button className="btn btn-ghost btn-sm" onClick={() => void load()}>Retry</button>
        </div>
      ) : board && onFilter ? (
        <TaskBoard tasks={tasks} projects={projects} navigate={onFilter} refreshAfterMove={(saved) => load(true, saved)} />
      ) : (
        <section aria-label="Active tasks" className="well">
          {listTasks.length ? <ul>{rows(listTasks)}</ul> : status || project ? (
            <p className="px-6 py-16 text-center font-medium">No tasks match these filters</p>
          ) : (
            <div className="px-6 py-16 text-center">
              <p className="font-medium">{taskId ? "Task not found" : "Nothing on Today yet"}</p>
              <p className="mt-1 text-sm text-muted">{taskId ? "Open Tasks to find your other tasks." : "Add something above when you’re ready."}</p>
            </div>
          )}
        </section>
      )}
      {!today && !taskId && <FromV1 />}
    </>
  );
  return (
    <div className="anim-fade">
      <header className={board ? "mb-4" : "mb-8"}>
        <h1 className="page-title">{taskId ? "Task" : today ? "Today" : "Tasks"}</h1>
        {!board && <p className="mt-1 text-muted">{taskId ? "Details, notes, and every change." : "A little focus for the day ahead."}</p>}
        {!taskId && <ShortcutHint />}
      </header>
      {today ? <TodayDashboard>{content}</TodayDashboard> : content}
    </div>
  );
}
