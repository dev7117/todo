import { useEffect, useRef, useState } from "react";
import { Bot, CalendarDays, Folder, Keyboard, Lightbulb, ListChecks, Search, Settings, X } from "lucide-react";
import { useCompact } from "./lib/useCompact";
import KeyboardLayer from "./components/KeyboardLayer";
import AgentsPage, { useAgentWork } from "./pages/AgentsPage";
import ProjectsPage from "./pages/ProjectsPage";
import ProjectPage from "./pages/ProjectPage";
import IdeasPage from "./pages/IdeasPage";
import IdeaPage from "./pages/IdeaPage";
import SearchPage from "./pages/SearchPage";
import HomePage from "./pages/HomePage";
import { AccentMenu, ThemeSwitch } from "./components/ThemeControls";

/* The mark: a check on a 28px accent square, radius 8. */
function Mark() {
  return (
    <span className="grid h-7 w-7 place-items-center rounded-[8px] bg-accent-fill text-accent-ink shadow-[inset_0_1px_0_rgb(255_255_255/0.18)]">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="h-[15px] w-[15px]">
        <path d="M5 12.5l4.5 4.5L19 7.5" />
      </svg>
    </span>
  );
}

interface Health {
  ok: boolean;
  version: string;
  schema_version: number;
}

/** App and schema version from /health, quietly, at the foot of the page. */
function BuildInfo() {
  const [health, setHealth] = useState<Health | null>(null);
  useEffect(() => {
    let live = true;
    fetch("/health")
      .then((r) => (r.ok ? r.json() : null))
      .then((body: Health | null) => live && setHealth(body))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  if (!health) return null;
  return (
    <p className="tabular mt-16 text-center text-xs text-faint">
      Todo v2 {health.version} · schema {health.schema_version}
    </p>
  );
}

function currentPath() {
  const url = new URL(window.location.href);
  const { pathname, searchParams } = url;
  if (pathname === "/" || pathname === "/morning" || pathname === "/morning/") {
    const task = searchParams.get("task");
    if (task !== null && /^\d+$/.test(task)) {
      url.pathname = `/tasks/${task}`;
      searchParams.delete("task");
    } else if (pathname === "/" && task === null &&
      ["project", "done", "today", "subtasks", "cancelled", "q"].some(key => searchParams.has(key))) {
      url.pathname = "/tasks";
    } else {
      url.pathname = "/today";
    }
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }
  return url.pathname + url.search;
}

const destinations = [
  { label: "Today", href: "/today", icon: CalendarDays },
  { label: "Tasks", href: "/tasks", icon: ListChecks },
  { label: "Projects", href: "/projects", icon: Folder },
  { label: "Ideas", href: "/ideas", icon: Lightbulb },
  { label: "Agents", href: "/agents", icon: Bot },
];

const taskPath = /^\/tasks\/(\d+)\/?$/;

export default function App() {
  const [path, setPath] = useState(currentPath);
  const pathname = path.split("?")[0];
  const project = /^\/projects\/(\d+)\/?$/.exec(pathname);
  const idea = /^\/ideas\/(\d+)\/?$/.exec(pathname);
  const task = taskPath.exec(pathname);
  const compact = useCompact();
  const [toolbar, setToolbar] = useState<"settings" | "search" | null>(null);
  const header = useRef<HTMLElement>(null);
  const settings = useRef<HTMLButtonElement>(null);
  const searchToggle = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const current = destinations.find(({ href }) => pathname.startsWith(href));
  const returnTo: string | undefined = task ? history.state?.returnTo : undefined;
  const boardSearch = task && returnTo ? new URL(returnTo, location.href).search : location.search;
  useEffect(() => { setToolbar(null); }, [path, compact]);
  useEffect(() => {
    if (!toolbar) return;
    if (toolbar === "search") searchInput.current?.focus();
    function outside(event: PointerEvent) {
      if (!header.current?.contains(event.target as Node)) setToolbar(null);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [toolbar]);
  const [query, setQuery] = useState(pathname === "/search" ? new URLSearchParams(window.location.search).get("q") ?? "" : "");
  const work = useAgentWork();
  useEffect(() => {
    const onPop = () => setPath(currentPath());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  useEffect(() => {
    if (pathname === "/search") setQuery(new URLSearchParams(path.split("?")[1]).get("q") ?? "");
  }, [path, pathname]);
  function navigate(event: React.MouseEvent<HTMLElement>, to: string) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigateTo(to);
  }
  function navigateTo(to: string, replace = false) {
    const openingTask = taskPath.test(to.split("?")[0]);
    const state = openingTask ? { returnTo: path } : null;
    if (replace) window.history.replaceState(state, "", to);
    else window.history.pushState(state, "", to);
    setPath(to);
    setToolbar(null);
    if (!openingTask) window.scrollTo(0, 0);
  }
  function closeTask() {
    if (returnTo) history.back();
    else {
      const params = new URLSearchParams(boardSearch);
      params.delete("focus");
      navigateTo("/tasks" + (params.size ? "?" + params : ""), true);
    }
  }
  const waiting = work.data?.waiting_on_dev.length ?? 0;
  const nav = <nav aria-label="Main navigation" className={compact ? "bottom-nav" : "flex items-center gap-1"}>
    {destinations.map(({ label, href, icon: Icon }) =>
      <a key={href} href={href} onClick={event => navigate(event, href)} aria-current={current?.href === href ? "page" : undefined}
        className={compact ? "relative flex min-h-14 flex-col items-center justify-center gap-1 text-[11px] font-medium text-muted aria-[current=page]:text-accent"
          : `btn btn-sm ${current?.href === href ? "btn-ghost" : "btn-quiet"}`}>
        {compact && <Icon size={20} aria-hidden />}{label}
        {label === "Agents" && waiting > 0 && <span className={compact ? "tag tag-accent absolute left-[55%] top-0" : "tag tabular"}
          aria-label={`${waiting} waiting on you`}>{waiting}</span>}
      </a>)}
  </nav>;
  return (
    <KeyboardLayer navigate={navigateTo} focusSearch={() => {
      if (compact) setToolbar("search");
      searchInput.current?.focus();
    }}>{(showShortcuts) => <div className="frame">
      <header ref={header} className="app-bar sticky top-0 z-40 border-b border-edge bg-panel/95 backdrop-blur-xl"
        onKeyDown={event => {
          if (event.key !== "Escape" || !toolbar || event.currentTarget.querySelector('[role="menu"]')) return;
          event.preventDefault();
          (toolbar === "search" ? searchToggle : settings).current?.focus();
          setToolbar(null);
        }}>
        <div className="mx-auto flex min-h-14 max-w-[1280px] items-center gap-1 px-4 lg:gap-4 lg:px-8">
          {compact ? <>
            <h1 className="mr-auto truncate text-xl font-semibold tracking-tight">{current?.label ?? "Search"}</h1>
            <button ref={searchToggle} className="btn btn-quiet btn-icon" aria-label="Search" aria-expanded={toolbar === "search"}
              onClick={() => setToolbar(toolbar === "search" ? null : "search")}>{toolbar === "search" ? <X size={20} /> : <Search size={20} />}</button>
            <button ref={settings} className="btn btn-quiet btn-icon" aria-label="Settings" aria-expanded={toolbar === "settings"}
              onClick={() => setToolbar(toolbar === "settings" ? null : "settings")}><Settings size={20} /></button>
          </> : <>
            <a href="/today" onClick={(event) => navigate(event, "/today")} className="inline-flex shrink-0 items-center gap-2.5 text-[0.9375rem] font-semibold tracking-[-0.015em]">
              <Mark /><span>Todo</span><span className="tag">v2</span>
            </a>
            {nav}
          </>}
          {(!compact || toolbar === "search") && <form role="search"
            className={compact ? "absolute inset-x-0 top-full flex gap-2 border-b border-edge bg-panel p-3" : "flex min-w-0 flex-1 gap-2"}
            onSubmit={event => { event.preventDefault(); navigateTo(`/search?q=${encodeURIComponent(query.trim())}`); }}>
            <input ref={searchInput} type="search" className="field field-sm min-w-0 flex-1" aria-label="Search tasks, ideas, and notes"
              placeholder="Search tasks, ideas, notes…" maxLength={500} value={query} onChange={(event) => setQuery(event.target.value)} />
            <button className="btn btn-ghost btn-sm">Search</button>
          </form>}
          {(!compact || toolbar === "settings") && <div className={compact ? "popover absolute right-4 top-full w-64 space-y-2 p-3" : "ml-auto flex items-center gap-1"}>
            <button className="btn btn-quiet btn-sm" aria-haspopup="dialog" onClick={() => {
              if (compact) { settings.current?.focus(); setToolbar(null); }
              showShortcuts();
            }}><Keyboard size={16} aria-hidden="true" /> Shortcuts</button>
            {compact ? <>
              <div className="flex items-center justify-between border-t border-edge pt-2">Theme <ThemeSwitch /></div>
              <div className="flex items-center justify-between">Accent <AccentMenu /></div>
            </> : <><AccentMenu /><ThemeSwitch /></>}
          </div>}
        </div>
      </header>
      {compact && nav}
      <main tabIndex={-1} className="mx-auto w-full max-w-[1280px] px-4 pb-24 pt-4 focus:outline-none sm:px-8 lg:pt-10" onClick={(event) => {
        const link = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[data-app-link]");
        if (link) navigate(event, link.getAttribute("href")!);
      }}>
        {pathname === "/search" ? <SearchPage key={path} query={new URLSearchParams(path.split("?")[1]).get("q") ?? ""} />
          : pathname === "/today" ? <HomePage key="today" today onFilter={navigateTo} />
          : pathname === "/agents" ? <AgentsPage work={work} />
          : idea ? <IdeaPage key={idea[1]} id={Number(idea[1])} />
          : /^\/ideas\/?$/.test(pathname) ? <IdeasPage onNavigate={navigateTo} />
          : project ? <ProjectPage key={project[1]} id={Number(project[1])} />
          : /^\/projects\/?$/.test(pathname) ? <ProjectsPage onNavigate={navigateTo} />
          : <HomePage key="board" taskId={task ? Number(task[1]) : undefined} search={boardSearch} onClose={closeTask} onFilter={navigateTo} />}
        <BuildInfo />
      </main>
    </div>}</KeyboardLayer>
  );
}
