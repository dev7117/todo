import { useState } from "react";
import { Check, ListChecks, Sun } from "lucide-react";
import { useKeyboardRow } from "../lib/taskKeyboard";
import { AttributionChips } from "./TaskAttribution";
import type { Project } from "../lib/projects";
import { statuses, type Status, type Task } from "../lib/tasks";

interface BoardProps {
  tasks: Task[];
  projects: Project[];
  navigate: (to: string, replace?: boolean) => void;
}

function Card({ task, project, parent, progress, selected, select, navigate }: {
  task: Task; project?: string; parent?: string; progress?: string;
  selected: boolean; select: (value: boolean) => void; navigate: BoardProps["navigate"];
}) {
  const detail = `/tasks/${task.id}`;
  const button = useKeyboardRow({
    task, selected, select,
    edit: (subtask) => navigate(detail + (subtask ? "?focus=subtask" : "")),
    blocks: () => navigate(detail + "?focus=blocks"),
  });
  return <li data-task-id={task.id}>
    <button ref={button} className={`well w-full space-y-2 p-3 text-left [overflow-wrap:anywhere] hover:border-line ${selected ? "border-accent bg-accent/10" : ""}`}
      onClick={() => navigate(detail)}>
      <span className="block font-medium leading-snug">{task.title}</span>
      {parent && <span className="block text-xs text-muted">Subtask of {parent}</span>}
      <span className="flex flex-wrap items-center gap-1">
        <span className="tag">{project ?? "No project"}</span>
        {progress && <span className="tag" aria-label={`${progress} subtasks done`}><ListChecks size={12} />{progress}</span>}
        {task.is_today && <span className="tag tag-accent"><Sun size={12} />On Today</span>}
        {selected && <span className="tag tag-accent"><Check size={12} />Selected</span>}
      </span>
      <AttributionChips task={task} />
    </button>
  </li>;
}

export default function TaskBoard({ tasks, projects, navigate }: BoardProps) {
  const [selection, setSelection] = useState<Set<number>>(new Set());
  const filters = new URLSearchParams(location.search);
  const projectIds = filters.getAll("project");
  const query = filters.get("q") ?? "";
  const search = query.trim().toLowerCase();
  const doneWindow = filters.get("done") ?? "7";
  const cutoff = Date.now() - (doneWindow === "30" ? 30 : 7) * 86400000;
  const columns = (Object.keys(statuses) as Status[]).filter((s) => s !== "cancelled" || filters.has("cancelled"));
  const projectNames = new Map(projects.map((project) => [project.id, project.title]));
  const taskNames = new Map(tasks.map((task) => [task.id, task.title]));
  const progress = new Map<number, { done: number; total: number }>();
  const groups = new Map<Status, Task[]>();
  for (const task of tasks) {
    if (task.parent_id !== null) {
      const count = progress.get(task.parent_id) ?? { done: 0, total: 0 };
      count.total++;
      if (task.status === "done") count.done++;
      progress.set(task.parent_id, count);
      if (!filters.has("subtasks")) continue;
    }
    if (filters.has("today") && !task.is_today) continue;
    if (projectIds.length && !projectIds.includes(String(task.project_id ?? "none"))) continue;
    if (search && ![task.title, task.notes].some((s) => s.toLowerCase().includes(search))) continue;
    if (task.status === "done" && doneWindow !== "all" && !(Date.parse(task.completed_at ?? "") >= cutoff)) continue;
    const group = groups.get(task.status) ?? [];
    group.push(task);
    groups.set(task.status, group);
  }
  function changeFilter(key: string, value: string) {
    if (key === "project" && !projectIds.includes(value)) filters.append(key, value);
    else if (key === "project") filters.delete(key, value);
    else if (value) filters.set(key, value);
    else filters.delete(key);
    navigate(location.pathname + (filters.size ? "?" + filters : ""), key === "q" && !!query);
  }
  return <>
    <div role="group" aria-label="Board filters" className="well mb-5 space-y-3 p-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <input type="search" aria-label="Filter tasks" placeholder="Filter titles and notes…" className="field field-sm min-w-40 flex-1"
          value={query} onChange={(e) => changeFilter("q", e.target.value)} />
        <label className="flex items-center gap-2 text-sm">Done
          <select aria-label="Done window" className="field field-sm" value={doneWindow}
            onChange={(e) => changeFilter("done", e.target.value === "7" ? "" : e.target.value)}>
            <option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="all">All time</option>
          </select>
        </label>
        {Object.entries({ today: "On Today only", subtasks: "Show subtasks", cancelled: "Show cancelled" }).map(([key, label]) =>
          <label key={key} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={filters.has(key)}
            onChange={(e) => changeFilter(key, e.target.checked ? "1" : "")} />{label}</label>)}
        <button className="btn btn-quiet btn-sm" onClick={() => navigate(location.pathname)}>Clear filters</button>
      </div>
      <div role="group" aria-label="Filter by project" className="flex flex-wrap items-center gap-1.5 border-t border-edge pt-2">
        <span className="eyebrow mr-1">Projects</span>
        {[{ id: "none", title: "No project" }, ...projects].map(({ id, title }) =>
          <button key={id} className="filter-tab border border-edge" aria-pressed={projectIds.includes(String(id))}
            onClick={() => changeFilter("project", String(id))}>
            {projectIds.includes(String(id)) && <Check size={13} />}{title}
          </button>)}
      </div>
    </div>
    <div aria-label="Task board" role="group" className="grid auto-cols-[minmax(12rem,1fr)] grid-flow-col items-start gap-3 overflow-x-auto p-1 pb-4">
      {columns.map((status) => {
        const cards = groups.get(status) ?? [];
        return <section key={status} aria-label={statuses[status]} data-column={status} className="min-w-0 rounded-xl bg-fg/[0.035] p-2">
          <h2 className="mb-2 flex items-center gap-2 px-1 py-1 text-sm font-semibold">
            {statuses[status]} <span className="tag ml-auto">{cards.length}</span>
          </h2>
          {cards.length ? <ul className="space-y-2">{cards.map((task) => {
            const count = progress.get(task.id);
            return <Card key={task.id} task={task} project={task.project_id === null ? undefined : projectNames.get(task.project_id)}
              parent={task.parent_id === null ? undefined : taskNames.get(task.parent_id)}
              progress={count && `${count.done}/${count.total}`} navigate={navigate} selected={selection.has(task.id)}
              select={(value) => setSelection((previous) => {
                const next = new Set(previous);
                if (value) next.add(task.id); else next.delete(task.id);
                return next;
              })} />;
          })}</ul> : <p className="p-3 text-sm text-muted">Nothing matches</p>}
        </section>;
      })}
    </div>
  </>;
}
