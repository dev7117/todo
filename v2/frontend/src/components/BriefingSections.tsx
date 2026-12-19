import { useContext, useEffect, useId, useRef, useState } from "react";
import { DndContext, PointerSensor, closestCenter, useDraggable, useDroppable, useSensor, useSensors } from "@dnd-kit/core";
import { ChevronDown, ChevronRight, GripVertical, X } from "lucide-react";
import type { Alert, Digest, Story } from "../lib/briefing";
import Title from "./BriefingTitle";
import { TaskKeyboard } from "../lib/taskKeyboard";

type Section = { key: string; label: string; stories: (Story | Alert)[]; truncated?: boolean };
const storageKey = "todo-v2-briefing-sections";
type Preferences = { order: string[]; collapsed: string[] };
function readPreferences(): Preferences {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (value && [value.order, value.collapsed].every(a => Array.isArray(a) && a.every(k => typeof k === "string")))
      return { order: [...new Set<string>(value.order)], collapsed: [...new Set<string>(value.collapsed)] };
  } catch { /* Storage may be unavailable or contain an older value. */ }
  return { order: [], collapsed: [] };
}

function NewsSection({ section, collapsed, toggle, move, busy, dismiss }: {
  section: Section; collapsed: boolean; toggle: () => void; move: (direction: number) => void;
  busy: boolean; dismiss: (ids: string[], section?: string) => void;
}) {
  const contentId = useId();
  const helpId = useId();
  const collapse = useRef<HTMLButtonElement>(null);
  const handle = useRef<HTMLButtonElement>(null);
  const { setNodeRef: dragRef, listeners, isDragging } = useDraggable({ id: section.key });
  const { setNodeRef: dropRef, isOver } = useDroppable({ id: section.key });
  function remove(ids: string[], all = false) {
    // The activated item disappears immediately; leave focus in its section.
    collapse.current?.focus();
    dismiss(ids, all ? section.key : undefined);
  }
  return <section ref={node => { dragRef(node); dropRef(node); }} aria-label={section.label}
    data-briefing-section={section.key}
    className={`min-w-0 rounded-lg ${isDragging ? "opacity-40" : ""} ${isOver ? "ring-2 ring-accent-ring" : ""}`}>
    <div className="mb-2 flex items-center gap-1">
      <h3 className="min-w-0 flex-1 font-semibold">
        <button ref={collapse} className="flex min-h-11 w-full items-center gap-1 text-left" aria-expanded={!collapsed}
          aria-controls={contentId} onClick={toggle}>
          {collapsed ? <ChevronRight size={16} className="shrink-0" /> : <ChevronDown size={16} className="shrink-0" />}
          {section.label}
        </button>
      </h3>
      <button className="btn btn-quiet btn-sm min-h-11" disabled={busy || !section.stories.length}
        aria-label={`Mark all ${section.label} read`} onClick={() => remove(section.stories.map(s => s.id), true)}>
        Mark all read
      </button>
      <button ref={handle} className="btn btn-quiet h-11 w-11 shrink-0 touch-none cursor-grab !p-0"
        aria-label={`Reorder ${section.label}`} aria-describedby={helpId} title="Drag or use Up and Down arrow keys"
        {...listeners} onKeyDown={event => {
          if (!["ArrowUp", "ArrowDown"].includes(event.key) || event.nativeEvent.isComposing) return;
          event.preventDefault(); event.stopPropagation();
          move(event.key === "ArrowUp" ? -1 : 1);
          requestAnimationFrame(() => handle.current?.focus());
        }}><GripVertical size={16} aria-hidden="true" /></button>
      <span id={helpId} className="sr-only">Drag to reorder, or press Up or Down arrow to move this section.</span>
    </div>
    <div id={contentId} hidden={collapsed}>
      {section.stories.length ? <ul className="well divide-y divide-edge">{section.stories.map(s => <li key={s.id} className="p-4">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1"><Title item={s} /></div>
          <button className="btn btn-quiet -mr-2 -mt-2 h-11 w-11 shrink-0 !p-0" disabled={busy}
            aria-label={`Mark ${s.title} read`} onClick={() => remove([s.id])}><X size={16} aria-hidden="true" /></button>
        </div>
        <p className="mt-1 text-sm">{s.summary}</p>
        <p className="mt-2 text-xs text-muted">{["topic" in s && s.topic, ...s.sources, "Unread", s.saved ? "Saved" : "Unsaved"].filter(Boolean).join(" · ")}</p>
      </li>)}</ul> : <p className="text-sm text-muted">No unread items.</p>}
      {section.truncated && <p className="mt-2 text-sm text-muted">More not shown.</p>}
    </div>
  </section>;
}

export default function BriefingSections({ digest }: { digest: Digest }) {
  const scope = useContext(TaskKeyboard);
  useEffect(() => () => { if (scope) scope.dragging = false; }, [scope]);
  const [preferences, setPreferences] = useState(readPreferences);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [message, setMessage] = useState("");
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  function save(next: Preferences) {
    setPreferences(next);
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* Keep usable in memory. */ }
  }
  const original: Section[] = [
    ...(digest.alerts?.length || digest.alerts_truncated ? [{ key: "alerts", label: "Alerts", stories: digest.alerts ?? [], truncated: digest.alerts_truncated }] : []),
    ...digest.topics.map(t => ({ key: t.topic, label: t.label ?? t.topic, stories: t.stories, truncated: t.truncated })),
  ];
  const keys = [...preferences.order.filter(k => original.some(s => s.key === k)),
    ...original.map(s => s.key).filter(k => !preferences.order.includes(k))];
  const sections = keys.map(key => {
    const section = original.find(s => s.key === key)!;
    return { ...section, stories: section.stories.filter(s => !s.read && !hidden.has(s.id)).slice(0, key === "alerts" ? 10 : 6) };
  });
  function move(key: string, target: number) {
    const from = keys.indexOf(key);
    if (target < 0 || target >= keys.length || from === target) return;
    const order = [...keys];
    order.splice(from, 1); order.splice(target, 0, key);
    // Retain preferences for sections absent from this edition.
    save({ ...preferences, order: [...order, ...preferences.order.filter(k => !keys.includes(k))] });
    setMessage(`${original.find(s => s.key === key)!.label} moved to position ${target + 1} of ${keys.length}.`);
  }
  async function dismiss(ids: string[], section?: string) {
    if (pending.current) return;
    pending.current = true; setBusy(true); setMessage("");
    setHidden(previous => new Set([...previous, ...ids]));
    let succeeded: string[] = [];
    try {
      const response = await fetch(section === undefined ? `/api/briefing/digests/${encodeURIComponent(ids[0])}/state` : "/api/briefing/read-section", {
        method: section === undefined ? "PATCH" : "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(section === undefined ? { read: true } : { section, ids }),
      });
      if (!response.ok) throw new Error();
      if (section === undefined) succeeded = ids;
      else {
        const result: { succeeded: string[]; failed: string[] } = await response.json();
        succeeded = ids.filter(id => result.succeeded.includes(id) && !result.failed.includes(id));
      }
    } catch { /* Failed or uncertain writes return to the list for retry. */ }
    const failed = ids.filter(id => !succeeded.includes(id));
    setHidden(previous => new Set([...previous].filter(id => !failed.includes(id))));
    setMessage(failed.length ? `${succeeded.length} marked read; ${failed.length} failed. Try again.` : `${succeeded.length} marked read.`);
    pending.current = false; setBusy(false);
  }
  const locallyHidden = new Set(original.flatMap(s => s.stories).filter(s => !s.read && hidden.has(s.id)).map(s => s.id)).size;
  return <>
    {digest.read_count !== undefined && <p className="mt-2 text-sm text-muted">{digest.read_count + locallyHidden} hidden</p>}
    <p role="status" className={message ? "mt-2 text-sm" : "sr-only"}>{message}</p>
    <DndContext sensors={sensors} collisionDetection={closestCenter}
      onDragStart={() => { if (scope) scope.dragging = true; }}
      onDragCancel={() => { if (scope) scope.dragging = false; }} onDragEnd={({ active, over }) => {
      if (scope) scope.dragging = false;
      if (over) move(String(active.id), keys.indexOf(String(over.id)));
    }}>
      <div className="mt-4 grid gap-5">{sections.map(section => <NewsSection key={section.key} section={section}
        collapsed={preferences.collapsed.includes(section.key)} busy={busy} dismiss={dismiss}
        toggle={() => save({ ...preferences, collapsed: preferences.collapsed.includes(section.key)
          ? preferences.collapsed.filter(k => k !== section.key) : [...preferences.collapsed, section.key] })}
        move={direction => move(section.key, keys.indexOf(section.key) + direction)} />)}</div>
    </DndContext>
  </>;
}
