import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { isOpenProject, type Project } from "../lib/projects";
import { composing } from "../lib/taskKeyboard";

const flags = { today: "On Today only", subtasks: "Show subtasks", cancelled: "Show cancelled" };
const windows: Record<string, string> = { "7": "Last 7 days", "30": "Last 30 days", all: "All time" };

function Menu({ label, count, children }: { label: string; count?: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const startAtEnd = useRef(false);
  const id = useId();

  useLayoutEffect(() => {
    const menu = panel.current;
    const button = trigger.current;
    if (!open || !menu || !button) return;
    function position() {
      if (!menu || !button) return;
      const rect = button.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom - 12;
      const above = rect.top - 12;
      const upwards = below < 240 && above > below;
      menu.style.top = upwards ? "auto" : "calc(100% + 4px)";
      menu.style.bottom = upwards ? "calc(100% + 4px)" : "auto";
      menu.style.maxHeight = Math.min(360, upwards ? above : below) + "px";
      menu.style.right = Math.min(0, rect.right - menu.offsetWidth - 8) + "px";
    }
    position();
    const items = menu.querySelectorAll("button");
    items[startAtEnd.current ? items.length - 1 : 0]?.focus({ preventScroll: true });
    if (startAtEnd.current) menu.scrollTop = menu.scrollHeight;
    startAtEnd.current = false;
    function outside(event: PointerEvent) {
      if (button?.contains(event.target as Node) || menu?.contains(event.target as Node)) return;
      setOpen(false);
      button?.focus({ preventScroll: true });
    }
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    };
  }, [open]);

  // Removing a selected, finished project also removes its menu item.
  useLayoutEffect(() => {
    if (open && document.activeElement === document.body) panel.current?.querySelector("button")?.focus();
  });

  return <div className="relative shrink-0">
    <button ref={trigger} className="btn btn-quiet btn-sm" aria-haspopup="menu" aria-expanded={open}
      aria-controls={open ? id : undefined} onClick={() => setOpen(!open)} onKeyDown={(event) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          startAtEnd.current = event.key === "ArrowUp";
          setOpen(true);
        }
      }}>
      {label}{!!count && <span className="tag tabular">{count}</span>}<ChevronDown size={13} />
    </button>
    {open && <div ref={panel} id={id} role="menu" aria-label={label}
      className="popover absolute z-30 w-56 max-w-[calc(100vw-1rem)] overflow-y-auto overscroll-contain p-1"
      onKeyDown={(event) => {
        if (composing(event.nativeEvent)) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          trigger.current?.focus();
        } else if (["Tab", "ArrowUp", "ArrowDown"].includes(event.key)) {
          event.preventDefault();
          const items = Array.from(event.currentTarget.querySelectorAll("button"));
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          const back = event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey);
          items[(index + (back ? -1 : 1) + items.length) % items.length].focus();
        }
      }}>{children}</div>}
  </div>;
}

function Choice({ label, checked, radio, toggle }: { label: string; checked: boolean; radio?: boolean; toggle: () => void }) {
  return <button role={radio ? "menuitemradio" : "menuitemcheckbox"} aria-checked={checked}
    className="flex min-h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-fg/[0.06]"
    onClick={toggle}>
    <span className="grid w-4 shrink-0 place-items-center text-accent">{checked && <Check size={14} />}</span>
    <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
  </button>;
}

export default function BoardFilters({ filters, projects, change, clear }: {
  filters: URLSearchParams; projects: Project[]; change: (key: string, value: string) => void; clear: () => void;
}) {
  const query = filters.get("q") ?? "";
  const chosen = filters.getAll("project");
  const done = filters.get("done") ?? "7";
  const choices = [{ id: "none", title: "No project" }, ...projects.filter(p => isOpenProject(p) || chosen.includes(String(p.id)))];
  const chips: { key: string; label: string; remove: () => void }[] = [];
  if (query) chips.push({ key: "q", label: query, remove: () => change("q", "") });
  for (const id of new Set(chosen)) {
    const label = choices.find(p => String(p.id) === id)?.title ?? `Project #${id}`;
    chips.push({ key: "project-" + id, label, remove: () => change("project", id) });
  }
  for (const [key, label] of Object.entries(flags)) {
    if (filters.has(key)) chips.push({ key, label, remove: () => change(key, "") });
  }
  if (done !== "7") chips.push({ key: "done", label: "Done · " + (windows[done] ?? done), remove: () => change("done", "") });

  return <div role="group" aria-label="Board filters" className="filter-toolbar mb-3 flex-col items-stretch md:flex-row md:items-center">
    <div className="flex min-w-0 items-center gap-1 md:shrink-0">
      <label className="relative min-w-0 flex-1 md:w-56">
        <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
        <input type="search" aria-label="Filter tasks" placeholder="Filter tasks…" className="field field-sm w-full pl-8"
          value={query} onChange={e => change("q", e.target.value)} />
      </label>
      <Menu label="Projects" count={chosen.length}>
        {choices.map(({ id, title }) => <Choice key={id} label={title} checked={chosen.includes(String(id))}
          toggle={() => change("project", String(id))} />)}
      </Menu>
      <Menu label="Filters">
        {Object.entries(flags).map(([key, label]) => <Choice key={key} label={label} checked={filters.has(key)}
          toggle={() => change(key, filters.has(key) ? "" : "1")} />)}
        <div role="group" aria-label="Done window" className="mt-1 border-t border-edge pt-1">
          <div className="eyebrow px-2 py-1.5">Done window</div>
          {Object.entries(windows).map(([value, label]) => <Choice key={value} label={label} radio checked={done === value}
            toggle={() => change("done", value === "7" ? "" : value)} />)}
        </div>
      </Menu>
    </div>
    {!!chips.length && <div className="flex min-w-0 items-center gap-1">
      <div aria-label="Active filters" role="group" className="flex min-w-0 items-center gap-1 overflow-x-auto py-0.5">
        {chips.map(({ key, label, remove }) => <button key={key} aria-label={`Remove ${label} filter`} onClick={remove}
          className="shrink-0 rounded-md"><span className="tag"><span className="max-w-32 truncate">{label}</span><X size={12} /></span></button>)}
      </div>
      <button className="btn btn-quiet btn-sm shrink-0" onClick={clear}>Clear filters</button>
    </div>}
  </div>;
}
