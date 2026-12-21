import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { isOpenProject } from "../lib/projects";
import { X } from "lucide-react";
import { composing, type KeyboardRow, type KeyboardScope, shortcutBlocked, TaskKeyboard, visibleRows } from "../lib/taskKeyboard";
import { request, statuses, type Status } from "../lib/tasks";

type Mode = "commands" | "status" | "project" | "help" | "create";
const titles: Record<Mode, string> = {
  commands: "Command palette", status: "Change status", project: "Move to project",
  help: "Keyboard shortcuts", create: "Quick add task",
};
const shortcutGroups = {
  Navigate: [
    ["/", "Focus search"], ["Ctrl K / Cmd K", "Open command palette"],
    ["Esc", "Close or clear selection"], ["?", "Show shortcuts"],
  ],
  Tasks: [
    ["j / ↓", "Next task"], ["k / ↑", "Previous task"], ["Enter", "Open focused task"],
    ["x", "Toggle task selection"], ["s", "Change status"], ["c", "Create task"],
  ],
  Board: [["h / l · ← / →", "Move card one column"], ["[ / ]", "Focus adjacent column"]],
};

export default function KeyboardLayer({ children, navigate }: {
  children: (showShortcuts: () => void, create: () => void) => ReactNode; navigate: (to: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const origin = useRef<HTMLElement | null>(null);
  const targets = useRef<KeyboardRow[]>([]);
  const [mode, setMode] = useState<Mode | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const scope = useRef<KeyboardScope>({ rows: new Map(), list: null, announce: setNotice, dragging: false }).current;

  useEffect(() => {
    if (!notice) return;
    const timeout = window.setTimeout(() => setNotice(""), 4500);
    return () => window.clearTimeout(timeout);
  }, [notice]);

  function open(next: Mode, rows: KeyboardRow[] = []) {
    if (!mode) {
      origin.current = document.activeElement as HTMLElement;
      targets.current = rows;
    }
    flushSync(() => { setQuery(""); setError(""); setNotice(""); setMode(next); });
  }
  function restore(previous: HTMLElement | null) {
    const id = previous?.closest<HTMLElement>("li[data-task-id]")?.dataset.taskId;
    const replacement = id ? scope.rows.get(Number(id))?.button : null;
    const fallback = visibleRows(scope)[0]?.button ?? document.querySelector<HTMLElement>('input[aria-label="Filter tasks"], main input:enabled, main button:enabled');
    if (previous?.isConnected && previous !== document.body && !previous.matches(":disabled") && !previous.closest("details:not([open])")) previous.focus();
    else (replacement ?? fallback ?? document.querySelector<HTMLElement>("main"))?.focus();
  }
  function close() {
    dialog.current?.close();
    // Make the next shortcut available before giving the invoking card focus.
    flushSync(() => { setMode(null); setBusy(false); });
    restore(origin.current);
  }
  function focusSearch() {
    document.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
  }
  function create() {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="New task"]:enabled');
    if (input) {
      if (mode) close();
      input.focus();
    } else open("create");
  }
  function go(to: string) {
    close(); navigate(to);
    document.querySelector<HTMLElement>("main")?.focus();
  }
  function single(run: (row: KeyboardRow) => void) {
    const [row] = targets.current;
    close();
    run(row);
  }
  async function apply(body: object, label: string, moving?: KeyboardRow) {
    if (busy) return;
    setBusy(true); setError("");
    const rows = moving ? [moving] : targets.current;
    const list = scope.list;
    try {
      const results = await Promise.allSettled(rows.map(({ task }) => request(`/${task.id}`, "PATCH", body)));
      await list?.refresh();
      const failures = rows.filter((_, index) => results[index].status === "rejected");
      if (moving) {
        flushSync(() => setBusy(false));
        if (document.activeElement === document.body || document.activeElement === moving.button) restore(moving.button);
        setNotice(failures.length ? "Could not move task. Try again." : `${moving.task.title} · ${label}`);
        return;
      }
      if (failures.length) {
        targets.current = failures;
        setError(`Could not update ${failures.length} of ${rows.length} tasks. Choose again to retry.`);
        return;
      }
      close();
      setNotice(`${label} · ${rows.length} ${rows.length === 1 ? "task" : "tasks"}`);
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  async function add() {
    if (busy || !query.trim()) return;
    setBusy(true); setError("");
    try {
      await request("", "POST", { title: query.trim(), ...(location.pathname === "/today" ? { today: true } : {}) });
      await scope.list?.refresh();
      close(); setNotice("Task created");
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  useLayoutEffect(() => {
    if (!mode) return;
    if (!dialog.current?.open) dialog.current?.showModal();
    (search.current ?? dialog.current?.querySelector("button"))?.focus();
  }, [mode]);

  useLayoutEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (scope.dragging) return;
      if (mode || busy || shortcutBlocked(event) || event.altKey) return;
      const rows = visibleRows(scope);
      const index = rows.findIndex((row) => row.button.closest("li")?.contains(event.target as Node));
      const selected = rows.filter((row) => row.selected);
      const current = selected.length ? selected : index >= 0 ? [rows[index]] : [];
      if (event.metaKey || event.ctrlKey) {
        if (event.key.toLowerCase() !== "k" || event.shiftKey) return;
        event.preventDefault(); open("commands", current); return;
      }
      const focused = rows[index];
      const board = scope.list?.board;
      switch (event.key) {
        case "h": case "ArrowLeft": case "l": case "ArrowRight": {
          if (!board || !focused) return;
          const columns = Array.from(document.querySelectorAll<HTMLElement>("[data-column]"), (el) => el.dataset.column as Status);
          const delta = event.key === "h" || event.key === "ArrowLeft" ? -1 : 1;
          const status = columns[columns.indexOf(focused.task.status) + delta];
          if (status && !event.repeat) void apply({ status }, statuses[status], focused);
          break;
        }
        case "[": case "]": {
          if (!board || !focused) return;
          const populated = [...new Set(rows.map((row) => row.task.status))];
          const status = populated[populated.indexOf(focused.task.status) + (event.key === "[" ? -1 : 1)];
          const across = rows.filter((row) => row.task.status === status);
          const rank = rows.filter((row) => row.task.status === focused.task.status).indexOf(focused);
          across[Math.min(rank, across.length - 1)]?.button.focus();
          break;
        }
        case "j": case "ArrowDown": case "k": case "ArrowUp": {
          if (!rows.length) return;
          const next = event.key === "j" || event.key === "ArrowDown";
          const column = board && focused ? rows.filter((row) => row.task.status === focused.task.status) : rows;
          const position = column.indexOf(focused);
          const adjacent = Math.max(0, Math.min(column.length - 1, position + (next ? 1 : -1)));
          column[position < 0 ? (next ? 0 : column.length - 1) : adjacent].button.focus();
          break;
        }
        case "x":
          if (index < 0) return;
          rows[index].select(!rows[index].selected); break;
        case "s":
          if (!current.length) return;
          open("status", current); break;
        case "/": focusSearch(); break;
        case "c": create(); break;
        case "?": open("help"); break;
        case "Escape":
          if (selected.length) selected.forEach((row) => row.select(false));
          else if (/^\/tasks\/\d+\/?$/.test(location.pathname)) go("/tasks");
          else return;
          break;
        default: return;
      }
      event.preventDefault();
    }
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  });

  const rows = targets.current;
  const actions: { id: string; label: string; run: () => void }[] = [];
  function action(label: string, run: () => void, id = label) { actions.push({ id, label, run }); }
  if (mode === "commands") {
    if (rows.length) {
      action("Move to project", () => open("project"));
      action("Set Today", () => void apply({ today: true }, "Set Today"));
      action("Clear Today", () => void apply({ today: false }, "Cleared Today"));
      action("Change status", () => open("status"));
      action("Complete tasks", () => void apply({ status: "done" }, "Completed"));
      action("Reopen tasks", () => void apply({ status: "todo" }, "Reopened"));
      if (rows.length === 1) {
        action("Edit task", () => single((row) => row.edit(false)));
        action("Add subtask", () => single((row) => row.edit(true)));
        action("Open notes and checklist", () => single((row) => row.blocks()));
      }
    }
    action("Quick add task", create);
    action("Search tasks, ideas and notes", () => { close(); focusSearch(); });
    action("Open Ideas", () => go("/ideas"));
    action("Open Projects", () => go("/projects"));
    action("Open Today", () => go("/today"));
    action("Open Calendar", () => go("/calendar"));
    action("Open Decisions", () => go("/decisions"));
    action("Open task list", () => go("/tasks"));
    action("Show keyboard shortcuts", () => open("help"));
  } else if (mode === "status") {
    for (const [status, label] of Object.entries(statuses)) action(label, () => void apply({ status }, label));
  } else if (mode === "project") {
    action("No project", () => void apply({ project_id: null }, "Removed project"));
    const chosen = new Set(rows.map(row => row.task.project_id));
    for (const project of scope.list?.projects ?? []) {
      if (isOpenProject(project) || chosen.has(project.id))
        action(project.title, () => void apply({ project_id: project.id }, project.title), String(project.id));
    }
  }
  const matches = actions.filter(({ label }) => label.toLowerCase().includes(query.trim().toLowerCase()));

  return <TaskKeyboard.Provider value={scope}>
    {children(() => open("help"), create)}
    <div role="status" className={notice ? "popover fixed bottom-4 left-4 z-30 px-4 py-2 text-sm" : "sr-only"}>{notice}</div>
    <dialog ref={dialog} className="keyboard-dialog popover" aria-labelledby="keyboard-title"
      onCancel={(event) => { event.preventDefault(); if (!busy) close(); }}
      onKeyDown={(event) => {
        if (composing(event.nativeEvent)) {
          if (event.key === "Escape") event.preventDefault();
          return;
        }
        if (busy) { event.preventDefault(); return; }
        const panel = event.currentTarget;
        const controls = Array.from(panel.querySelectorAll<HTMLElement>("input:enabled, button:enabled"));
        const index = controls.indexOf(document.activeElement as HTMLElement);
        if (event.key === "Tab") {
          if (index === (event.shiftKey ? 0 : controls.length - 1)) {
            event.preventDefault(); controls[event.shiftKey ? controls.length - 1 : 0]?.focus();
          }
        } else if (["ArrowDown", "ArrowUp"].includes(event.key) && matches.length) {
          event.preventDefault();
          const options = Array.from(panel.querySelectorAll<HTMLButtonElement>("[data-command]"));
          const i = options.indexOf(document.activeElement as HTMLButtonElement);
          options[event.key === "ArrowDown" ? (i + 1) % options.length : (i <= 0 ? options.length - 1 : i - 1)].focus();
        } else if (event.key === "Enter" && event.target === search.current) {
          event.preventDefault();
          if (mode === "create") void add(); else matches[0]?.run();
        }
      }}>
      {mode && <>
        <div className="mb-4 flex items-center justify-between gap-4">
          <h2 id="keyboard-title" className="section-title">{titles[mode]}</h2>
          <button className="btn btn-quiet btn-sm" aria-label="Close dialog" disabled={busy} onClick={close}><X size={16} /></button>
        </div>
        {mode === "help" ? Object.entries(shortcutGroups).map(([group, shortcuts]) =>
          (group !== "Board" || scope.list?.board) && <section key={group} className="mt-4">
            <h3 className="eyebrow">{group}</h3>
            <dl className="divide-y divide-edge">{shortcuts.map(([key, label]) =>
              <div key={key} className="flex items-center justify-between gap-3 py-1.5 text-sm">
                <dt>{label}</dt><dd><kbd className="tag">{key}</kbd></dd>
              </div>)}</dl>
          </section>) : <>
          {(mode === "project" || mode === "status" || (mode === "commands" && rows.length > 0)) &&
            <p className="mb-3 text-sm text-muted">{rows.length === 1 ? rows[0].task.title : `${rows.length} tasks selected`}</p>}
          <input ref={search} className="field mb-2 w-full" aria-label={mode === "create" ? "Task title" : "Filter choices"}
            placeholder={mode === "create" ? "Task title…" : "Type to filter…"} value={query} readOnly={busy} onChange={(e) => setQuery(e.target.value)} />
          {mode === "create" ? <button className="btn btn-primary" disabled={busy || !query.trim()} onClick={() => void add()}>Add task</button> :
            <div className="space-y-1">{matches.map(({ id, label, run }) =>
              <button key={id} data-command className="btn btn-quiet w-full justify-start" disabled={busy} onClick={run}>{label}</button>)}
              {!matches.length && <p className="py-2 text-sm text-muted">No matches</p>}</div>}
          {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
        </>}
      </>}
    </dialog>
  </TaskKeyboard.Provider>;
}
