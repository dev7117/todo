import { expect, test, type Page } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({ server: { port: 0 }, logLevel: "error" });
  await server.listen();
});
test.afterAll(async () => { await server?.close(); });

type Row = {
  id: number; title: string; status: string; is_today: boolean; notes: string;
  parent_id: number | null; project_id: number | null; completed_at: string | null;
};

async function mock(page: Page) {
  const seed = (id: number, title: string, status = "todo", is_today = false, project_id: number | null = null): Row => ({
    id, title, status, is_today, notes: "", parent_id: null, project_id,
    completed_at: status === "done" ? new Date().toISOString() : null,
  });
  const tasks: Row[] = [
    seed(1, "Sketch the trail map", "todo", true, 1),
    seed(2, "Confirm paper stock", "in_progress", true, 1),
    seed(3, "Book the market stall", "todo", true, 2),
    seed(4, "Measure the workbench", "planning", false, 2),
    seed(5, "Scan reference sketches", "done", false, 1),
    seed(6, "Reserve the loading bay", "done", false, 2),
  ];
  const projects = ["Field Guide", "Winter Market"].map((title, i) => ({
    id: i + 1, title, status: "active", progress: { done: 0, total: 2, percent: 0 },
  }));
  const posts: unknown[] = [];
  const patches: { id: number; body: Record<string, unknown> }[] = [];
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    let json: unknown = [];
    if (path === "/api/tasks" && req.method() === "POST") {
      const body = req.postDataJSON();
      posts.push(body);
      const task = { ...seed(tasks.length + 1, body.title, "todo", !!body.today), parent_id: body.parent_id ?? null };
      tasks.push(task); json = task;
    } else if (path === "/api/tasks") json = tasks;
    else if (path === "/api/projects") json = projects;
    else if (path.startsWith("/api/projects/")) {
      const project = projects.find(p => p.id === Number(path.split("/").pop()))!;
      json = { ...project, tasks: tasks.filter(task => task.project_id === project.id) };
    } else if (/^\/api\/tasks\/\d+$/.test(path) && req.method() === "PATCH") {
      const id = Number(path.split("/").pop());
      const body = req.postDataJSON();
      patches.push({ id, body });
      const { today, ...fields } = body;
      if (fields.status === "done") fields.completed_at = new Date().toISOString();
      else if (fields.status) fields.completed_at = null;
      json = Object.assign(tasks.find(row => row.id === id)!, fields, today === undefined ? {} : { is_today: today });
    } else if (path === "/api/agent-work") json = { waiting_on_dev: [{}, {}] };
    else if (path === "/api/from-v1") json = { enabled: false, items: [] };
    await route.fulfill({ json });
  });
  await page.route("**/health", (route) => route.fulfill({ json: { version: "test", schema_version: 6 } }));
  return { tasks, posts, patches };
}

const url = (path: string) => new URL(path, server.resolvedUrls!.local[0]).href;

test.describe("desktop", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("P1: task detail opens as a side panel with live controls and subtasks", async ({ page }) => {
    const { patches } = await mock(page);
    await page.goto(url("/tasks?project=1"));
    await page.getByRole("button", { name: /^Sketch the trail map / }).click();
    const panel = page.getByRole("dialog");
    await expect(panel).toHaveAccessibleName("Sketch the trail map");
    await expect(page).toHaveURL(/\/tasks\/1$/);
    // A right-side panel over the board, not a full page.
    const box = (await panel.boundingBox())!;
    expect(box.x + box.width).toBeGreaterThanOrEqual(1439);
    expect(box.width).toBeLessThan(900);
    await expect(page.getByRole("group", { name: "Task board" })).toBeAttached();

    await expect(panel.getByRole("heading", { level: 1, name: "Sketch the trail map" })).toBeVisible();
    await expect(panel.getByLabel("Title", { exact: true })).toHaveCount(0);
    await panel.getByLabel("Status").selectOption("waiting");
    await expect.poll(() => patches.at(-1)).toEqual({ id: 1, body: { status: "waiting" } });
    await panel.getByRole("button", { name: "Today" }).click();
    await expect.poll(() => patches.at(-1)).toEqual({ id: 1, body: { today: false } });

    await panel.getByRole("button", { name: "Edit title" }).click();
    await panel.getByLabel("Title", { exact: true }).fill("Sketch the river trail map");
    await panel.getByRole("button", { name: "Save" }).click();
    await expect(panel.getByRole("heading", { level: 1, name: "Sketch the river trail map" })).toBeVisible();

    await panel.getByLabel("New subtask for Sketch the river trail map").fill("Mark the footbridge");
    await panel.getByRole("button", { name: "Add subtask" }).click();
    const subtasks = panel.getByRole("region", { name: "Subtasks" });
    await expect(subtasks.getByRole("link", { name: "Mark the footbridge" })).toBeVisible();
    await expect(subtasks.getByText("0/1 done")).toBeVisible();
    await subtasks.getByLabel("Complete Mark the footbridge").click();
    await expect(subtasks.getByText("1/1 done")).toBeVisible();

    // History and bot attribution are secondary, collapsed sections.
    await expect(panel.getByRole("textbox", { name: "Bot", exact: true })).toBeHidden();
    await expect(panel.getByText("History", { exact: true })).toBeVisible();

    await panel.getByRole("button", { name: "Back" }).click();
    await expect(panel).toBeHidden();
    await expect(page).toHaveURL(/\/tasks\?project=1$/);
  });

  test("P2: desktop keeps the header navigation and has no bottom bar", async ({ page }) => {
    await mock(page);
    await page.goto(url("/tasks"));
    const nav = page.getByRole("navigation", { name: "Main navigation" });
    await expect(nav).toHaveCount(1);
    expect(await nav.evaluate(node => node.closest("header") !== null)).toBe(true);
    await expect(page.getByRole("banner").getByRole("button", { name: "Shortcuts" })).toBeVisible();
    await expect(page.getByRole("banner").getByLabel("Search tasks, ideas, and notes")).toBeVisible();
  });

  test("P3: Quick Add inherits the single project filter and Today, with removable chips", async ({ page }) => {
    const { posts, patches, tasks } = await mock(page);
    await page.goto(url("/tasks?project=1&today=1"));
    await expect(page.getByRole("button", { name: "Remove Field Guide from Quick Add" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Remove Today from Quick Add" })).toBeVisible();
    await page.getByLabel("New task", { exact: true }).fill("Order foldout proofs");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByRole("button", { name: /^Order foldout proofs / })).toBeVisible();
    expect(posts.at(-1)).toEqual({ title: "Order foldout proofs", today: true });
    expect(patches.at(-1)).toEqual({ id: tasks.length, body: { project_id: 1 } });

    // Removing an inherited default can hide the new task; offer a way to it.
    await page.getByRole("button", { name: "Remove Field Guide from Quick Add" }).click();
    await page.getByLabel("New task", { exact: true }).fill("Call the bindery");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Task created outside this view." })).toBeVisible();
    await page.getByRole("link", { name: "View task" }).click();
    await expect(page.getByRole("dialog", { name: "Call the bindery" })).toBeVisible();
  });

  test("P3: the project page adds tasks to its project and Manage tasks filters the board", async ({ page }) => {
    const { patches, tasks } = await mock(page);
    await page.goto(url("/projects/2"));
    await page.getByLabel("New task", { exact: true }).fill("Print stall signage");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByRole("region", { name: "Active project tasks" }).getByText("Print stall signage")).toBeVisible();
    expect(patches.at(-1)).toEqual({ id: tasks.length, body: { project_id: 2 } });
    await page.getByRole("link", { name: "Manage tasks" }).click();
    await expect(page).toHaveURL(/\/tasks\?project=2$/);
    await expect(page.getByRole("button", { name: "Remove Winter Market from Quick Add" })).toBeVisible();
  });

  test("P4: desktop defaults to Board and remembers List", async ({ page }) => {
    await mock(page);
    await page.goto(url("/tasks"));
    await expect(page.getByRole("group", { name: "Task board" })).toBeVisible();
    await page.getByRole("button", { name: "List", exact: true }).click();
    await expect(page.getByRole("group", { name: "Task list" })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("group", { name: "Task list" })).toBeVisible();
    await expect(page.getByRole("button", { name: "List", exact: true })).toHaveAttribute("aria-pressed", "true");
  });

  test("P5: Today drops impossible statuses and completing offers Undo", async ({ page }) => {
    const { patches } = await mock(page);
    await page.goto(url("/today"));
    const status = page.getByLabel("Filter by status");
    await expect(status.locator("option")).toHaveText(["All statuses", "Todo", "Planning", "In progress", "Waiting"]);
    await expect(page.getByText("3 active tasks")).toBeVisible();
    await page.getByLabel("Complete Sketch the trail map").click();
    const toast = page.getByRole("status").filter({ hasText: "Sketch the trail map" });
    await expect(toast).toContainText("Finished");
    await expect(page.getByRole("button", { name: "Edit Sketch the trail map" })).toHaveCount(0);
    await toast.getByRole("button", { name: "Undo" }).click();
    await expect.poll(() => patches.at(-1)).toEqual({ id: 1, body: { status: "todo" } });
    await expect(page.getByRole("button", { name: "Edit Sketch the trail map" })).toBeVisible();

    await page.getByLabel("Today for Book the market stall").click();
    await expect(page.getByRole("status").filter({ hasText: "Removed from Today" })).toBeVisible();
    await page.getByRole("button", { name: "Undo" }).click();
    await expect.poll(() => patches.at(-1)).toEqual({ id: 3, body: { today: true } });
    await expect(page.getByRole("button", { name: "Edit Book the market stall" })).toBeVisible();
  });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("P1: a task opens full screen and Back restores filters and scroll", async ({ page }) => {
    await mock(page);
    await page.goto(url("/tasks?project=2"));
    await page.evaluate(() => window.scrollTo(0, 120));
    const before = await page.evaluate(() => window.scrollY);
    await page.getByRole("button", { name: /^Book the market stall / }).click();
    const panel = page.getByRole("dialog", { name: "Book the market stall" });
    const box = (await panel.boundingBox())!;
    expect(box.x).toBe(0);
    expect(box.width).toBe(390);
    await panel.getByRole("button", { name: "Back" }).click();
    await expect(page).toHaveURL(/\/tasks\?project=2$/);
    expect(await page.evaluate(() => window.scrollY)).toBe(before);
  });

  test("P2: compact toolbar, settings menu and bottom navigation", async ({ page }) => {
    await mock(page);
    await page.goto(url("/today"));
    const banner = page.getByRole("banner");
    await expect(banner.getByRole("heading", { name: "Today" })).toBeVisible();
    await expect(banner.getByLabel("Search tasks, ideas, and notes")).toHaveCount(0);
    await expect(banner.getByRole("button", { name: "Shortcuts" })).toHaveCount(0);
    const nav = page.getByRole("navigation", { name: "Main navigation" });
    await expect(nav.getByRole("link")).toHaveText(["Today", "Tasks", "Projects", "Ideas", "Agents2"]);
    await expect(nav.getByLabel("2 waiting on you")).toBeVisible();
    const navBox = (await nav.boundingBox())!;
    expect(navBox.y + navBox.height).toBe(844);
    for (const link of await nav.getByRole("link").all()) expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    for (const name of ["Search", "Settings"]) {
      expect((await banner.getByRole("button", { name, exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }

    await banner.getByRole("button", { name: "Settings" }).click();
    await expect(banner.getByRole("button", { name: "Shortcuts" })).toBeVisible();
    await expect(banner.getByRole("button", { name: "Accent color" })).toBeVisible();
    await expect(banner.getByText("Theme")).toBeVisible();

    await banner.getByRole("button", { name: "Search", exact: true }).click();
    await expect(banner.getByLabel("Search tasks, ideas, and notes")).toBeFocused();

    await nav.getByRole("link", { name: "Projects" }).click();
    await expect(banner.getByRole("heading", { name: "Projects" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Projects" })).toHaveAttribute("aria-current", "page");
  });

  test("P4: phones default to List with Done collapsed and status chips move tasks", async ({ page }) => {
    const { patches } = await mock(page);
    await page.goto(url("/tasks"));
    const list = page.getByRole("group", { name: "Task list" });
    await expect(list).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    const done = list.getByRole("button", { name: /^Done/ });
    await expect(done).toHaveAttribute("aria-expanded", "false");
    await expect(done).toContainText("2");
    await expect(list.getByText("Scan reference sketches")).toHaveCount(0);

    await list.getByLabel("Status for Measure the workbench").selectOption("in_progress");
    await expect.poll(() => patches.at(-1)).toEqual({ id: 4, body: { status: "in_progress" } });
    await expect(list.getByRole("region", { name: "In progress" }).getByText("Measure the workbench")).toBeVisible();

    await list.getByRole("button", { name: /^Todo/ }).click();
    await expect(list.getByRole("region", { name: "Todo" }).getByRole("listitem")).toHaveCount(0);
    await done.click();
    await expect(list.getByText("Scan reference sketches")).toBeVisible();

    await page.getByRole("button", { name: "Board", exact: true }).click();
    await page.reload();
    await expect(page.getByRole("group", { name: "Task board" })).toBeVisible();
  });

  test("P5: phone Today puts the task list before Briefing and hides filters behind one button", async ({ page }) => {
    await mock(page);
    await page.goto(url("/today"));
    await expect(page.getByText("3 active tasks")).toBeVisible();
    await expect(page.getByLabel("Filter by status")).toBeHidden();
    await page.getByRole("button", { name: "Filters" }).click();
    await page.getByLabel("Filter by status").selectOption("in_progress");
    await expect(page.getByRole("button", { name: "Filters" })).toContainText("1");
    await expect(page.getByRole("region", { name: "Active tasks" }).getByRole("listitem")).toHaveCount(1);
    const quickAdd = (await page.getByLabel("New task").boundingBox())!;
    const tasks = (await page.getByRole("region", { name: "Active tasks" }).boundingBox())!;
    expect(quickAdd.y).toBeLessThan(tasks.y);
  });
});

test("P6: every accent preset reaches 4.5:1 for buttons and small accent text in both modes", async ({ page }) => {
  await mock(page);
  await page.goto(url("/projects"));
  await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
  for (const mode of ["light", "dark"]) {
    for (const accent of ["#4f6ef7", "#7c5cf5", "#16a36a", "#ea6a2e", "#e0457b", "#be603c"]) {
      await page.evaluate(([m, a]) => {
        localStorage.setItem("todo-theme-mode", m);
        localStorage.setItem("todo-accent", a);
      }, [mode, accent]);
      await page.reload();
      await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
      const ratios = await page.evaluate(() => {
        const css = getComputedStyle(document.documentElement);
        const rgb = (name: string) => css.getPropertyValue(name).trim().split(/\s+/).map(Number);
        const lum = (c: number[]) => {
          const [r, g, b] = c.map(v => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const ratio = (a: number[], b: number[]) => {
          const [x, y] = [lum(a), lum(b)];
          return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
        };
        const text = rgb("--c-accent-text");
        return {
          button: ratio(rgb("--c-accent-fill"), rgb("--c-accent-ink")),
          canvas: ratio(text, rgb("--c-panel")),
          tile: ratio(text, rgb("--c-tile")),
          tint: ratio(text, rgb("--c-accent-subtle")),
          ring: ratio(rgb("--c-accent-ring"), rgb("--c-panel")),
        };
      });
      const label = `${mode} ${accent}`;
      expect(ratios.button, label).toBeGreaterThanOrEqual(4.5);
      expect(ratios.canvas, label).toBeGreaterThanOrEqual(4.5);
      expect(ratios.tile, label).toBeGreaterThanOrEqual(4.5);
      expect(ratios.tint, label).toBeGreaterThanOrEqual(4.5);
      expect(ratios.ring, label).toBeGreaterThanOrEqual(3);
    }
  }
});
