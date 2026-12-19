import { useEffect, useState } from "react";
import { Columns3, List, SlidersHorizontal, X } from "lucide-react";
import { flushSync } from "react-dom";
import { useCompact } from "../lib/useCompact";
import { taskFilter, todayStatus } from "../lib/taskFilters";
import TaskComposer from "../components/TaskComposer";
import TaskDetail from "../components/TaskDetail";
import { type RemovedTasks, useTaskList } from "../lib/taskKeyboard";
import TodayDashboard from "../components/TodayDashboard";
import TaskBoard from "../components/TaskBoard";
import FromV1 from "../components/FromV1";

import { isOpenProject, type Project, projectRequest } from "../lib/projects";
import TaskRow from "../components/TaskRow";
import { isFinished, request, statuses, type Task, type Status, taskTree } from "../lib/tasks";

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

interface Props {
  today?: boolean;
  taskId?: number;
  search?: string;
  onClose?: () => void;
  onFilter: (to: string, replace?: boolean) => void;
}

export default function HomePage({ today = false, taskId, search = location.search, onClose, onFilter }: Props) {
  const compact = useCompact();
  const [view, setView] = useState(() => localStorage.getItem("todo-v2-task-view"));
  const list = view === "list" || (view !== "board" && compact);
  const [collapsed, setCollapsed] = useState(new Set<Status>(["done"]));
  const [showFilters, setShowFilters] = useState(false);
  const [undo, setUndo] = useState<{ tasks: Task[]; action: "status" | "today" }>();
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState(false);
  const removed: RemovedTasks = (tasks, action) => {
    setRestoreError(false);
    setUndo({ tasks, action });
  };
  useEffect(() => {
    if (!undo || restoring || restoreError) return;
    const timer = window.setTimeout(() => setUndo(undefined), 6000);
    return () => clearTimeout(timer);
  }, [undo, restoring, restoreError]);

  async function restore() {
    if (!undo) return;
    setRestoring(true);
    const results = await Promise.allSettled(undo.tasks.map(task =>
      request<Task>(`/${task.id}`, "PATCH", undo.action === "today" ? { today: true } : { status: task.status })));
    const failed = undo.tasks.filter((_, index) => results[index].status === "rejected");
    setTasks(current => current.map(task => {
      const result = results[undo.tasks.findIndex(old => old.id === task.id)];
      return result?.status === "fulfilled" ? result.value : task;
    }));
    setRestoreError(!!failed.length);
    setUndo(failed.length ? { ...undo, tasks: failed } : undefined);
    setRestoring(false);
  }

  const [projects, setProjects] = useState<Project[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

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

  useTaskList(projects, () => load(true), !today && !list, today ? removed : undefined);
  const filters = new URLSearchParams(search);
  const matches = taskFilter(filters, today);
  const status = todayStatus(filters);
  const project = filters.get("project");
  const eligible = projects.filter(p => isOpenProject(p) && filters.getAll("project").includes(String(p.id)));
  function filter(key: string, value: string) {
    if (value) filters.set(key, value);
    else filters.delete(key);
    onFilter(location.pathname + (filters.size ? "?" + filters : ""));
  }

  const update = (task: Task) => {
    const old = tasks.find(t => t.id === task.id);
    if (today && old?.is_today && !isFinished(old)) {
      if (!task.is_today) removed([old], "today");
      else if (isFinished(task)) removed([old], "status");
    }
    setTasks(current => current.map(t => t.id === task.id ? task : t));
    if (old?.project_id !== task.project_id) void load(true, task).catch(() => setLoadError("Could not refresh project assignments."));
  };
  const active = tasks.filter(task => task.is_today && !isFinished(task));
  const listTasks = today ? tasks.filter(matches) : [];
  const append = (task: Task) => setTasks((current) => [...current, task]);
  const rows = (group: Task[]) => taskTree(group).map(({ task, depth }) => (
    <TaskRow key={task.id} task={task} tasks={tasks} projects={projects} depth={depth} onChange={update} onAdd={append} />
  ));

  const quickAdd = <TaskComposer today={today || filters.has("today")} project={eligible.length === 1 ? eligible[0] : undefined}
    disabled={loading || !!loadError} visible={task => matches(task) && (today || !list || !collapsed.has(task.status))} onAdd={append} />;
  const content = (
    <>
      {today && compact && <div className="mb-1 flex items-center justify-between">
        <span className="section-title">Active tasks</span>
        <button className="btn btn-quiet btn-sm min-h-11" aria-expanded={showFilters} onClick={() => setShowFilters(!showFilters)}>
          <SlidersHorizontal size={15} /> Filters {!!(status || project) && <span className="tag tag-accent">{Number(!!status) + Number(!!project)}</span>}
        </button>
      </div>}
      {today && (!compact || showFilters) && <div role="group" aria-label="Today filters" className="filter-toolbar mb-3">
        <select aria-label="Filter by status" className="field field-sm min-w-0" value={status ?? ""} onChange={(e) => filter("status", e.target.value)}>
          <option value="">All statuses</option>
          {Object.entries(statuses).filter(([value]) => value !== "done" && value !== "cancelled").map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <select aria-label="Filter by project" className="field field-sm min-w-0 max-w-56 truncate" value={project ?? ""} onChange={(e) => filter("project", e.target.value)}>
          <option value="">All projects</option><option value="none">No project</option>
          {projects.filter(p => isOpenProject(p) || String(p.id) === project).map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
        </select>
      </div>}
      {loading ? <p role="status" className="text-muted">Loading tasks…</p> : loadError ? (
        <div role="alert" className="well p-4">
          <p className="mb-2 text-danger">{loadError}</p>
          <button className="btn btn-ghost btn-sm" onClick={() => void load()}>Retry</button>
        </div>
      ) : !today ? (
        <TaskBoard tasks={tasks} list={list} filters={filters} matches={matches} collapsed={collapsed} toggle={status => setCollapsed(previous => {
          const next = new Set(previous);
          if (next.has(status)) next.delete(status); else next.add(status);
          return next;
        })} projects={projects} navigate={onFilter} refreshAfterMove={(saved) => load(true, saved)} />
      ) : (
        <section aria-label="Active tasks" className="well">
          {listTasks.length ? <ul>{rows(listTasks)}</ul> : status || project ? (
            <p className="px-6 py-16 text-center font-medium">No tasks match these filters</p>
          ) : (
            <div className="px-6 py-16 text-center">
              <p className="font-medium">Nothing on Today yet</p>
              <p className="mt-1 text-sm text-muted">Add something above when you’re ready.</p>
            </div>
          )}
        </section>
      )}
      {!today && <FromV1 />}
      {undo && <div role="status" className="notice popover flex items-center gap-3 px-4 py-2">
        <span className="min-w-0 truncate">{restoreError ? "Could not restore tasks." :
          `${undo.tasks.length === 1 ? undo.tasks[0].title : undo.tasks.length + " tasks"} · ${undo.action === "today" ? "Removed from Today" : "Finished"}`}</span>
        <button disabled={restoring} className="btn btn-ghost btn-sm min-h-11" onClick={restore}>{restoreError ? "Retry" : "Undo"}</button>
        <button className="btn btn-icon btn-quiet" aria-label="Dismiss" onClick={() => setUndo(undefined)}><X size={14} /></button>
      </div>}
    </>
  );
  const heading = <header className={`flex items-center justify-between gap-2 ${today ? "mb-3 lg:mb-8" : "mb-3 lg:mb-4"}`}>
    {!compact && <div>
      <h1 className="page-title">{today ? "Today" : "Tasks"}</h1>
      <ShortcutHint />
    </div>}
    {today ? <p className="flex w-full items-center justify-between gap-2 text-sm text-muted lg:w-auto">
      <time>{new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}</time>
      <span className="tag">{active.length} active {active.length === 1 ? "task" : "tasks"}</span>
    </p> : <div className="view-switch segmented max-lg:w-full" role="group" aria-label="Task view">
      {(["board", "list"] as const).map(value => <button key={value} className="filter-tab flex-1 justify-center"
        aria-pressed={list === (value === "list")} onClick={() => {
          setView(value);
          localStorage.setItem("todo-v2-task-view", value);
        }}>{value === "board" ? <><Columns3 size={15} /> Board</> : <><List size={15} /> List</>}</button>)}
    </div>}
  </header>;
  return (
    <div className="anim-fade">
      {today ? <TodayDashboard heading={heading} quickAdd={quickAdd}>{content}</TodayDashboard> : <>{heading}{quickAdd}{content}</>}
      {taskId !== undefined && onClose && !loading && !loadError && <TaskDetail key={taskId} task={tasks.find(task => task.id === taskId)}
        tasks={tasks} projects={projects} onChange={update} onAdd={append} close={onClose} />}
    </div>
  );
}
