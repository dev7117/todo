import { useCallback, useEffect, useRef, useState } from "react";
import TaskRow from "../components/TaskRow";
import { projectRequest, type Project } from "../lib/projects";
import { useTaskList } from "../lib/taskKeyboard";
import { isFinished, request, taskTree, type Task } from "../lib/tasks";

export default function MorningToday() {
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState(false);
  const generation = useRef(0);
  const load = useCallback(async () => {
    const current = ++generation.current;
    try {
      // Row editors need all possible parents, including tasks outside Today.
      const [all, choices] = await Promise.all([request<Task[]>(), projectRequest<Project[]>()]);
      if (generation.current !== current) return;
      setTasks(all);
      setProjects(choices);
      setError(false);
    } catch {
      if (generation.current === current) setError(true);
    }
  }, []);
  useEffect(() => {
    void load();
    window.addEventListener("focus", load);
    return () => { generation.current++; window.removeEventListener("focus", load); };
  }, [load]);
  useTaskList(projects, load);
  const rows = taskTree((tasks ?? []).filter(task => task.is_today && !isFinished(task)));
  return <section aria-labelledby="morning-today">
    <h2 id="morning-today" className="mb-3 text-xl font-semibold">Today</h2>
    <div className="well">
      {error ? <p role="alert" className="p-4">Could not load today’s tasks. <button className="btn btn-sm btn-ghost" onClick={load}>Retry</button></p>
        : tasks === null ? <p className="p-4 text-muted">Loading tasks…</p>
        : rows.length ? <ul>{rows.map(({ task, depth }) => <TaskRow key={task.id} task={task} tasks={tasks}
          depth={depth} projects={projects} onChange={load} onAdd={load} />)}</ul>
        : <p className="p-4 text-muted">Nothing on Today yet.</p>}
    </div>
  </section>;
}
