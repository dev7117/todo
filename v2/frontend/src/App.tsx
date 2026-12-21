import { type ReactNode, useEffect, useState } from "react";
import { Bot, CalendarDays, FolderKanban, Inbox, Keyboard, Lightbulb, ListChecks, Plus, Search, Sun } from "lucide-react";
import KeyboardLayer from "./components/KeyboardLayer";
import AgentsPage, { useAgentWork } from "./pages/AgentsPage";
import ProjectsPage from "./pages/ProjectsPage";
import ProjectPage from "./pages/ProjectPage";
import IdeasPage from "./pages/IdeasPage";
import IdeaPage from "./pages/IdeaPage";
import SearchPage from "./pages/SearchPage";
import HomePage from "./pages/HomePage";
import { AppearanceMenu } from "./components/ThemeControls";
import MeetingsCard, { useMeetingSource } from "./components/MeetingsCard";
import { DecisionsSection } from "./components/DecisionCards";
import { useDecisions } from "./lib/decisions";

/* The mark: a check on a 28px square, radius 8. */
function Mark() {
  return (
    <span className="brand-mark">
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
    <p className="tabular mt-12 text-center text-xs text-faint">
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

function CalendarPage() {
  const meetings = useMeetingSource();
  return <div className="anim-fade">
    <header className="mb-5"><h1 className="page-title">Calendar</h1>
      <p className="mt-1 text-muted">Meetings by day. Hide the ones that don’t need you.</p></header>
    <MeetingsCard meetings={meetings} defaultExpanded />
  </div>;
}

function DecisionsPage({ decisions }: { decisions: ReturnType<typeof useDecisions> }) {
  return <div className="anim-fade">
    <header className="mb-5"><h1 className="page-title">Decisions</h1>
      <p className="mt-1 text-muted">What your agents need from you, and what you’ve answered.</p></header>
    <DecisionsSection decisions={decisions} grid="lg:grid-cols-2" />
  </div>;
}

function NavPill({ to, label, icon, current, count, countLabel, navigate }: {
  to: string; label: string; icon: ReactNode; current: boolean; count?: number; countLabel?: string;
  navigate: (event: React.MouseEvent<HTMLElement>, to: string) => void;
}) {
  return <a href={to} onClick={(event) => navigate(event, to)} aria-current={current ? "page" : undefined} className="nav-pill">
    <span className="hidden xl:contents">{icon}</span>{label}
    {!!count && <span className="nav-count" aria-label={countLabel}>{count}</span>}
  </a>;
}

export default function App() {
  const [path, setPath] = useState(currentPath);
  const pathname = path.split("?")[0];
  const project = /^\/projects\/(\d+)\/?$/.exec(pathname);
  const idea = /^\/ideas\/(\d+)\/?$/.exec(pathname);
  const task = /^\/tasks\/(\d+)\/?$/.exec(pathname);
  const [query, setQuery] = useState(pathname === "/search" ? new URLSearchParams(window.location.search).get("q") ?? "" : "");
  const work = useAgentWork();
  const decisions = useDecisions();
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
    if (replace) window.history.replaceState(null, "", to);
    else window.history.pushState(null, "", to);
    setPath(to);
    window.scrollTo(0, 0);
  }
  return (
    <KeyboardLayer navigate={navigateTo}>{(showShortcuts, create) => <div className="frame">
      <header className="app-header sticky top-0 z-40 backdrop-blur-xl backdrop-saturate-150">
        <div className="shell grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2.5 py-2.5 lg:grid-cols-[auto_minmax(0,1fr)_auto] lg:gap-x-5 lg:py-3">
          <a href="/today" onClick={(event) => navigate(event, "/today")} className="brand shrink-0 lg:col-start-1 lg:row-start-1">
            <Mark />
            <span>Todo</span>
          </a>
          <nav aria-label="Main navigation" className="main-nav col-span-2 row-start-2 lg:col-span-1 lg:col-start-2 lg:row-start-1 lg:justify-center">
            <NavPill to="/today" label="Today" icon={<Sun size={15} aria-hidden="true" />} current={pathname === "/today"} navigate={navigate} />
            <NavPill to="/tasks" label="Tasks" icon={<ListChecks size={15} aria-hidden="true" />} current={pathname.startsWith("/tasks")} navigate={navigate} />
            <NavPill to="/calendar" label="Calendar" icon={<CalendarDays size={15} aria-hidden="true" />} current={pathname === "/calendar"} navigate={navigate} />
            <NavPill to="/decisions" label="Decisions" icon={<Inbox size={15} aria-hidden="true" />} current={pathname === "/decisions"} navigate={navigate}
              count={decisions.waiting} countLabel={`${decisions.waiting} waiting on you`} />
            <NavPill to="/projects" label="Projects" icon={<FolderKanban size={15} aria-hidden="true" />} current={pathname.startsWith("/projects")} navigate={navigate} />
            <NavPill to="/ideas" label="Ideas" icon={<Lightbulb size={15} aria-hidden="true" />} current={pathname.startsWith("/ideas")} navigate={navigate} />
            <NavPill to="/agents" label="Agents" icon={<Bot size={15} aria-hidden="true" />} current={pathname === "/agents"} navigate={navigate}
              count={work.data?.waiting_on_dev.length} countLabel={`${work.data?.waiting_on_dev.length} waiting on you`} />
          </nav>
          <div className="flex items-center justify-end gap-1.5 sm:gap-2 lg:col-start-3 lg:row-start-1">
            <form role="search" className="nav-search" onSubmit={(event) => {
              event.preventDefault(); navigateTo(`/search?q=${encodeURIComponent(query.trim())}`);
            }}>
              <Search size={15} aria-hidden="true" />
              <input type="search" aria-label="Search tasks, ideas, and notes" title="Search (/)"
                placeholder="Search tasks, ideas, notes…" maxLength={500} value={query} onChange={(event) => setQuery(event.target.value)} />
            </form>
            <button type="button" className="add-btn" onClick={create}><Plus size={16} aria-hidden="true" />Add task</button>
            <button type="button" className="icon-btn" aria-label="Shortcuts" title="Keyboard shortcuts (?)" aria-haspopup="dialog" onClick={showShortcuts}>
              <Keyboard size={16} aria-hidden="true" />
            </button>
            <AppearanceMenu />
          </div>
        </div>
      </header>
      <main tabIndex={-1} className="shell pb-16 pt-5 focus:outline-none sm:pt-6" onClick={(event) => {
        const link = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[data-app-link]");
        if (link) navigate(event, link.getAttribute("href")!);
      }}>
        {pathname === "/search" ? <SearchPage key={path} query={new URLSearchParams(path.split("?")[1]).get("q") ?? ""} />
          : pathname === "/today" ? <HomePage key="today" today onFilter={navigateTo} decisions={decisions} />
          : pathname === "/calendar" ? <CalendarPage />
          : pathname === "/decisions" ? <DecisionsPage decisions={decisions} />
          : task ? <HomePage key={pathname} taskId={Number(task[1])} />
          : pathname === "/agents" ? <AgentsPage work={work} />
          : idea ? <IdeaPage key={idea[1]} id={Number(idea[1])} />
          : /^\/ideas\/?$/.test(pathname) ? <IdeasPage onNavigate={navigateTo} />
          : project ? <ProjectPage key={project[1]} id={Number(project[1])} />
          : /^\/projects\/?$/.test(pathname) ? <ProjectsPage onNavigate={navigateTo} />
          : <HomePage key="board" onFilter={navigateTo} />}
        <BuildInfo />
      </main>
    </div>}</KeyboardLayer>
  );
}
