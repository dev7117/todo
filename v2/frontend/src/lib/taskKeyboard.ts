import { createContext, useContext, useLayoutEffect, useRef } from "react";
import type { Project } from "./projects";
import type { Task } from "./tasks";

export function composing(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229;
}

export function shortcutBlocked(event: KeyboardEvent) {
  const target = event.target;
  return event.defaultPrevented || composing(event) || !(target instanceof HTMLElement)
    || target.isContentEditable || !!target.closest("input, textarea, select, [role=textbox]")
    || !!document.querySelector('dialog[open], [role=menu], [role=listbox]:not(select)');
}

export interface KeyboardRow {
  task: Task;
  button: HTMLButtonElement;
  selected: boolean;
  select: (value: boolean) => void;
  edit: (subtask: boolean) => void;
  blocks: () => void;
}

export type RemovedTasks = (tasks: Task[], action: "status" | "today") => void;

interface TaskList {
  removed?: RemovedTasks;
  board: boolean;
  projects: Project[];
  refresh: () => Promise<void>;
}

export interface KeyboardScope {
  dragging: boolean;
  announce: (message: string) => void;
  rows: Map<number, KeyboardRow>;
  list: TaskList | null;
}

export const TaskKeyboard = createContext<KeyboardScope | null>(null);

export function useTaskList(projects: Project[], refresh: () => Promise<void>, board = false, removed?: RemovedTasks) {
  const scope = useContext(TaskKeyboard);
  useLayoutEffect(() => {
    if (!scope) return;
    scope.list = { projects, refresh, board, removed };
    return () => { scope.list = null; };
  });
}

export function useKeyboardRow(row: Omit<KeyboardRow, "button">) {
  const scope = useContext(TaskKeyboard);
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!scope || !button.current) return;
    scope.rows.set(row.task.id, { ...row, button: button.current });
    return () => { scope.rows.delete(row.task.id); };
  });
  return button;
}

// DOM order includes nested subtasks and excludes the collapsed finished section.
export function visibleRows(scope: KeyboardScope) {
  return Array.from(document.querySelectorAll<HTMLLIElement>("li[data-task-id]"))
    .filter((li) => !li.closest("details:not([open])"))
    .map((li) => scope.rows.get(Number(li.dataset.taskId)))
    .filter((row): row is KeyboardRow => !!row && !row.button.disabled);
}
