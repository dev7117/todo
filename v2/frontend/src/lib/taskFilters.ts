import { isFinished, type Task } from "./tasks";

export function todayStatus(filters: URLSearchParams) {
  const status = filters.get("status");
  return status === "done" || status === "cancelled" ? null : status;
}

// Use the same predicate for rendering and for Quick Add's visibility notice.
export function taskFilter(filters: URLSearchParams, today: boolean) {
  const projects = filters.getAll("project");
  const status = todayStatus(filters);
  const search = filters.get("q")?.trim().toLowerCase();
  const window = filters.get("done");
  const cutoff = Date.now() - (window === "30" ? 30 : 7) * 86400000;
  return (task: Task) => {
    if (projects.length && !projects.includes(String(task.project_id ?? "none"))) return false;
    if (today) return task.is_today && !isFinished(task) && (!status || task.status === status);
    if (task.parent_id !== null && !filters.has("subtasks")) return false;
    if (filters.has("today") && !task.is_today) return false;
    if (search && ![task.title, task.notes].some(s => s.toLowerCase().includes(search))) return false;
    if (task.status === "cancelled") return filters.has("cancelled");
    return task.status !== "done" || window === "all" || Date.parse(task.completed_at ?? "") >= cutoff;
  };
}
