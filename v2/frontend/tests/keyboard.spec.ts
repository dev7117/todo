import { expect, test, type Page } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({ server: { port: 0 }, logLevel: "error" });
  await server.listen();
});
test.afterAll(async () => { await server?.close(); });

test.beforeEach(async ({ page }) => {
  const seed = (id: number, title: string, status = "todo", is_today = false) => ({
    id, title, status, is_today, notes: "", parent_id: null as number | null,
    project_id: null as number | null, completed_at: null as string | null,
  });
  const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  const tasks = [
    ...["Draft", "Review", "Publish"].map((title, i) => seed(i + 1, title, "todo", true)),
    seed(4, "Sort donations", "planning"), seed(5, "Check inventory", "planning"),
    { ...seed(6, "Shelve returns", "done", true), project_id: 1, notes: "Annex", completed_at: ago(12) },
    { ...seed(7, "Order labels", "done", true), notes: "Annex", completed_at: ago(2) },
    { ...seed(8, "Audit shelves", "done"), project_id: 2, completed_at: ago(40) },
    { ...seed(9, "Proof title"), parent_id: 1 }, seed(10, "Retire catalog", "cancelled"),
  ];
  const projects = ["Library", "Archive", "Lantern index", "Almanac", "Print shelf",
    ...Array.from({ length: 12 }, (_, i) => `Folio ${i + 1}`)].map((title, i) => ({
    id: i + 1, title, status: ["active", "active", "done", "archived", "paused"][i] ?? "active",
    progress: { done: 0, total: 2, percent: 0 },
  }));
  tasks[3].project_id = 3;
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    let json: unknown = [];
    if (path === "/api/tasks" && req.method() === "POST") {
      const { title, today, parent_id } = req.postDataJSON();
      const task = seed(tasks.length + 1, title, "todo", !!today);
      task.parent_id = parent_id ?? null;
      tasks.push(task); json = task;
    } else if (path === "/api/tasks") json = tasks;
    else if (path === "/api/projects") json = projects;
    else if (path.startsWith("/api/projects/")) {
      const project = projects.find(p => p.id === Number(path.split("/").pop()))!;
      if (req.method() === "PATCH") Object.assign(project, req.postDataJSON());
      json = { ...project, tasks: tasks.filter(task => task.project_id === project.id) };
    } else if (req.method() === "PATCH") {
      const task = tasks.find((row) => row.id === Number(path.split("/").pop()));
      const { today, ...fields } = req.postDataJSON();
      if (fields.status === "done") fields.completed_at = ago(0);
      json = Object.assign(task!, fields, today === undefined ? {} : { is_today: today });
    }
    else if (path === "/api/agent-work") json = { waiting_on_dev: [] };
    else if (path === "/api/from-v1") json = { enabled: false, items: [] };
    await route.fulfill({ json });
  });
  await page.route("**/health", (route) => route.fulfill({ json: { version: "test", schema_version: 6 } }));
  await page.goto(server.resolvedUrls!.local[0]);
  await expect(page.getByRole("button", { name: "Edit Draft" })).toBeVisible();
});

async function command(page: Page, label: string) {
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("dialog")).toHaveAccessibleName("Command palette");
  await expect(page.getByLabel("Filter choices")).toBeFocused();
  await page.keyboard.type(label);
  await page.keyboard.press("Enter");
}

test("bookmarks open the linked task, filtered board, or Today", async ({ page }) => {
  const base = page.url();
  for (const [bookmark, destination] of [
    ["/?task=1", "/tasks/1"],
    ["/?q=Draft&task=1&project=1#saved", "/tasks/1?q=Draft&project=1#saved"],
    ["/morning?task=1&status=todo#saved", "/tasks/1?status=todo#saved"],
  ]) {
    await page.goto(new URL(bookmark, base).href);
    await expect(page).toHaveURL(new URL(destination, base).href);
    await expect(page.getByRole("heading", { name: "Draft", exact: true })).toBeVisible();
  }
  for (const filter of ["project=1&project=2", "done=all", "today=1", "subtasks=1", "cancelled=1", "q=Draft"]) {
    const suffix = `?${filter}&view=saved#board`;
    await page.goto(new URL("/" + suffix, base).href);
    await expect(page).toHaveURL(new URL("/tasks" + suffix, base).href);
    await expect(page.getByRole("group", { name: "Task board" })).toBeVisible();
  }
  for (const [bookmark, suffix] of [
    ["/", ""], ["/?status=todo#saved", "?status=todo#saved"],
    ["/morning", ""], ["/morning/?project=1#saved", "?project=1#saved"],
  ]) {
    await page.goto(new URL(bookmark, base).href);
    await expect(page).toHaveURL(new URL("/today" + suffix, base).href);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Today");
  }
  await expect(page.getByRole("navigation").getByRole("link")).toHaveText(["Today", "Tasks", "Projects", "Ideas", "Agents"]);
});

test("header and palette open contextual help, and hint dismissal survives reload", async ({ page }) => {
  await expect(page).toHaveURL(/\/today$/);
  const headerButton = page.getByRole("banner").getByRole("button", { name: "Shortcuts" });
  await expect(headerButton).toBeInViewport();
  await headerButton.click();
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(help.getByRole("heading", { level: 3 })).toHaveText(["Navigate", "Tasks"]);
  await expect(help.getByText("Ctrl K / Cmd K")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(headerButton).toBeFocused();
  await command(page, "Open task list");
  await expect(page).toHaveURL(/\/tasks$/);
  await command(page, "Show keyboard shortcuts");
  await expect(help.getByRole("heading", { level: 3 })).toHaveText(["Navigate", "Tasks", "Board"]);
  await page.keyboard.press("Escape");
  const hint = page.getByText("Press ? for shortcuts, Ctrl K for commands");
  await expect(hint).toBeVisible();
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();
  await page.reload();
  await expect(page.getByRole("group", { name: "Task board" })).toBeVisible();
  await expect(hint).toHaveCount(0);
  await page.getByRole("link", { name: "Todo v2" }).click();
  await expect(page).toHaveURL(/\/today$/);
  await expect(hint).toHaveCount(0);
});

test("editing, composition, native selects and open dialogs own their keys", async ({ page }) => {
  const keys = "jkxsc/?";
  await page.keyboard.press("/");
  await page.keyboard.type(keys);
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("searchbox")).toHaveValue(keys);
  const row = page.getByRole("button", { name: "Edit Draft" });
  await row.focus();
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["h", "l", "j", "x", "s", "?", "c", "/"])
      await row.dispatchEvent("keydown", { key, ...ime });
    await expect(row).toBeFocused();
  }
  await page.keyboard.press("Enter");
  await page.getByRole("textbox", { name: "Notes", exact: true }).focus();
  await page.keyboard.type(keys);
  await expect(page.getByRole("textbox", { name: "Notes", exact: true })).toHaveValue(keys);
  await page.keyboard.press("Escape");
  await expect(row).toBeFocused();
  const field = page.locator("[contenteditable]");
  await page.evaluate(() => {
    const editor = document.createElement("div");
    editor.contentEditable = "true"; document.body.append(editor);
  });
  await field.focus(); await page.keyboard.type(keys);
  await expect(field).toHaveText(keys);
  const filter = page.getByRole("combobox", { name: "Filter by status", exact: true });
  await filter.focus(); await page.keyboard.press("s");
  await expect(filter).toBeFocused();
  await row.focus(); await page.keyboard.press("s");
  const options = page.getByRole("dialog");
  await page.keyboard.press("ArrowDown");
  for (const key of ["j", "x", "c", "/", "?", "Control+k"]) await page.keyboard.press(key);
  await expect(options).toHaveAccessibleName("Change status");
  await expect(options.getByRole("button", { name: "Todo" })).toBeFocused();
  // Walk both tab boundaries and return to the exact invoker.
  await options.getByRole("button", { name: "Cancelled" }).focus();
  await page.keyboard.press("Tab");
  await expect(options.getByRole("button", { name: "Close dialog" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(options.getByRole("button", { name: "Cancelled" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(row).toBeFocused();
});

test("palette changes exactly the selected tasks and returns focus", async ({ page }) => {
  await page.getByRole("link", { name: "Tasks", exact: true }).click();
  const card = (name: string) => page.getByRole("button", { name: new RegExp("^" + name + " ") });
  await card("Draft").focus();
  for (const key of ["x", "ArrowDown", "x", "s"]) await page.keyboard.press(key);
  await page.keyboard.type("waiting"); await page.keyboard.press("Enter");
  const second = card("Review");
  const waiting = page.getByRole("region", { name: "Waiting" });
  await expect(waiting.getByRole("button", { name: /^Review / })).toBeFocused();
  await command(page, "Move to project");
  await expect(page.getByRole("dialog")).toHaveAccessibleName("Move to project");
  await page.keyboard.type("Library"); await page.keyboard.press("Enter");
  await expect(second).toBeFocused();
  for (const title of ["Draft", "Review"]) {
    await expect(waiting.getByRole("button", { name: new RegExp(title) })).toContainText("Library");
  }
  await expect(card("Publish")).toContainText("No project");
  for (const [label, count] of [["Clear Today", 0], ["Set Today", 1]] as const) {
    await command(page, label);
    await expect(second).toBeFocused();
    for (const title of ["Draft", "Review"])
      await expect(card(title).getByText("On Today")).toHaveCount(count);
  }
  await page.keyboard.press("Escape"); await page.keyboard.press("k");
  await command(page, "Add subtask");
  await expect(page.getByLabel("New subtask for Draft")).toBeFocused();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await card("Review").focus();
  await command(page, "Quick add");
  await expect(page.getByLabel("New task", { exact: true })).toBeFocused();
  await card("Review").focus();
  await command(page, "Open Ideas"); await expect(page.getByRole("heading", { name: "Ideas", exact: true })).toBeVisible();
  await command(page, "Open Projects"); await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
});

test("a reloaded filter scopes commands and focus recovers when a task leaves the list", async ({ page }) => {
  await page.getByRole("combobox", { name: "Filter by status" }).selectOption("todo");
  await page.reload();
  await expect(page.getByRole("combobox", { name: "Filter by status" })).toHaveValue("todo");
  await expect(page.getByRole("button", { name: "Edit Draft" })).toBeVisible();
  await page.keyboard.press("j");
  await command(page, "Complete tasks");
  await expect(page.getByRole("button", { name: "Edit Draft" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit Review" })).toBeFocused();
});

test("board navigation and status moves keep focus on the card", async ({ page }) => {
  await page.getByRole("link", { name: "Tasks", exact: true }).click();
  const card = (name: string) => page.getByRole("button", { name: new RegExp("^" + name + " ") });
  const first = card("Draft");
  await expect(first).toBeVisible();
  await page.keyboard.press("j"); await expect(first).toBeFocused();
  await page.keyboard.press("k"); await expect(first).toBeFocused();
  await page.keyboard.press("j"); await expect(card("Review")).toBeFocused();
  await page.keyboard.press("]"); await expect(card("Check inventory")).toBeFocused();
  await page.keyboard.press("["); await expect(card("Review")).toBeFocused();
  await page.keyboard.press("k");
  for (const [key, status] of [["l", "Planning"], ["ArrowRight", "In progress"], ["l", "Waiting"], ["h", "In progress"], ["ArrowLeft", "Planning"]]) {
    await page.keyboard.press(key);
    await expect(page.getByRole("region", { name: status, exact: true }).getByRole("button", { name: /^Draft / })).toBeFocused();
  }
  for (const key of ["s", "Control+k"]) {
    await page.keyboard.press(key); await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape"); await expect(first).toBeFocused();
  }
  await first.dispatchEvent("keydown", { key: "l", isComposing: true });
  await expect(page.getByRole("region", { name: "Planning" }).getByRole("button", { name: /^Draft / })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Draft", exact: true })).toBeVisible();
  await page.locator("main").focus();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(page.getByLabel("New task", { exact: true })).toBeEnabled();
  await page.keyboard.press("c"); await page.keyboard.type("Deliver books"); await page.keyboard.press("Enter");
  await expect(page.getByRole("region", { name: "Todo" }).getByRole("button", { name: /Deliver books/ })).toBeVisible();
});

test("board filters combine, survive reload and clear back to defaults", async ({ page }) => {
  await page.getByRole("link", { name: "Tasks", exact: true }).click();
  const board = page.getByRole("group", { name: "Task board" });
  const done = board.getByRole("region", { name: "Done", exact: true });
  await expect(done.getByRole("button")).toHaveCount(1);
  await expect(board.getByText("Subtask of Draft")).toHaveCount(0);
  const filtersButton = page.getByRole("button", { name: "Filters", exact: true });
  const projectsButton = page.getByRole("button", { name: /^Projects/ });
  await filtersButton.click();
  await page.getByRole("menuitemcheckbox", { name: "Show subtasks" }).click();
  await expect(board.getByText("Subtask of Draft")).toBeVisible();
  await page.getByRole("menuitemcheckbox", { name: "Show cancelled" }).click();
  await expect(board.getByText("Retire catalog")).toBeVisible();
  await page.getByRole("menuitemradio", { name: "All time" }).click();
  await expect(done.getByRole("button")).toHaveCount(3);
  await page.getByRole("menuitemradio", { name: "Last 30 days" }).click();
  await expect(done.getByRole("button")).toHaveCount(2);
  await projectsButton.click();
  const projects = page.getByRole("menu", { name: "Projects" });
  await projects.getByText("Library").click();
  await expect(done.getByRole("button")).toHaveCount(1);
  await projects.getByText("No project").click();
  await page.getByRole("searchbox", { name: "Filter tasks" }).fill("annex");
  await filtersButton.click();
  await page.getByRole("menuitemcheckbox", { name: "On Today only" }).click();
  const url = page.url();
  expect([...new URL(url).searchParams].sort()).toEqual([
    ["q", "annex"], ["project", "1"], ["project", "none"], ["cancelled", "1"],
    ["today", "1"], ["subtasks", "1"], ["done", "30"],
  ].sort());
  await page.reload(); await expect(page).toHaveURL(url);
  await expect(board.getByRole("button")).toHaveCount(2);
  await expect(done.getByText("Shelve returns")).toBeVisible();
  await expect(done.getByText("Order labels")).toBeVisible();
  await expect(projectsButton).toHaveAccessibleName("Projects 2");
  await projectsButton.click();
  await expect(projects.getByRole("menuitemcheckbox", { name: "Library" })).toBeChecked();
  await expect(projects.getByRole("menuitemcheckbox", { name: "No project" })).toBeChecked();
  await filtersButton.click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Show subtasks" })).toBeChecked();
  await expect(page.getByRole("menuitemcheckbox", { name: "Show cancelled" })).toBeChecked();
  await expect(page.getByRole("menuitemcheckbox", { name: "On Today only" })).toBeChecked();
  await expect(page.getByRole("menuitemradio", { name: "Last 30 days" })).toBeChecked();
  await page.keyboard.press("Escape");
  const search = page.getByRole("searchbox", { name: "Filter tasks" });
  await expect(search).toHaveValue("annex");
  await search.fill(""); await search.pressSequentially("hljkxs");
  await search.press("Control+k");
  await expect(search).toBeFocused(); await expect(search).toHaveValue("hljkxs");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(done.getByText("Nothing matches")).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page).toHaveURL(new URL("/tasks", url).href);
  await expect(done.getByRole("button")).toHaveCount(1);
  await expect(board.getByText("Selected")).toHaveCount(0);
  await expect(board.getByText("Subtask of Draft")).toHaveCount(0);
  await expect(board.getByRole("region", { name: "Cancelled" })).toHaveCount(0);
});

test("toolbar menus trap focus, own shortcuts and dismiss before clearing selection", async ({ page }) => {
  await page.goto(new URL("/tasks?q=Draft&today=1", page.url()).href);
  const card = page.getByRole("button", { name: /^Draft / });
  await card.focus();
  await page.keyboard.press("x");
  for (const name of ["Projects", "Filters"]) {
    const trigger = page.getByRole("button", { name, exact: true });
    const menu = page.getByRole("menu", { name });
    await trigger.focus();
    for (const key of ["Enter", "Space", "ArrowUp", "ArrowDown"]) {
      await page.keyboard.press(key);
      const items = menu.locator("button");
      await expect(key === "ArrowUp" ? items.last() : items.first()).toBeFocused();
      if (key === "ArrowUp") await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Shift+Tab");
      await expect(items.last()).toBeFocused();
      await page.keyboard.press("Tab");
      await page.keyboard.press("ArrowDown");
      await expect(items.nth(1)).toBeFocused();
      await page.keyboard.press("ArrowUp");
      await page.keyboard.press("?");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await expect(card).toContainText("Selected");
      await expect(page.getByLabel("Filter tasks")).toHaveValue("Draft");
      await expect(page).toHaveURL(/q=Draft&today=1$/);
    }
    await page.keyboard.press("?");
    await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
    await page.keyboard.press("Escape");
  }
});

test("finished projects stay on cards and in their current choices", async ({ page }) => {
  const base = page.url();
  const go = (path: string) => page.goto(new URL(path, base).href);
  await go("/projects");
  const heading = (name: string) => page.getByRole("heading", { name, exact: true });
  await expect(heading("Print shelf")).toBeVisible();
  await expect(heading("Lantern index")).toHaveCount(0);
  await expect(heading("Almanac")).toHaveCount(0);
  const showDone = page.getByLabel("Show done");
  await showDone.check();
  await page.reload();
  await expect(showDone).toBeChecked();
  await expect(heading("Lantern index")).toBeVisible();
  await expect(heading("Almanac")).toBeVisible();
  await showDone.uncheck();
  await heading("Library").click();
  await page.getByRole("button", { name: "Mark done" }).click();
  await expect(page.locator("main header").getByText("Done", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "← Projects" }).click();
  await expect(heading("Print shelf")).toBeVisible();
  await expect(heading("Library")).toHaveCount(0);

  await go("/projects/3");
  await expect(heading("Lantern index")).toBeVisible();
  const picker = page.getByLabel("Project for Sort donations");
  await expect(picker).toHaveValue("3");
  await expect(picker.getByRole("option", { name: "Lantern index" })).toHaveCount(1);
  await expect(picker.getByRole("option", { name: "Almanac" })).toHaveCount(0);
  await expect(picker.getByRole("option", { name: "Library" })).toHaveCount(0);
  await expect(picker.getByRole("option", { name: "Print shelf" })).toHaveCount(1);

  await go("/tasks");
  const card = page.getByRole("button", { name: /^Sort donations / });
  await expect(card).toContainText("Lantern index");
  await card.focus();
  await command(page, "Move to project");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Lantern index" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Almanac" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Library" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Print shelf" })).toBeVisible();
  await go("/?project=4&q=folio&today=1&subtasks=1&cancelled=1&done=all");
  await expect(page).toHaveURL(/\/tasks\?project=4&q=folio&today=1&subtasks=1&cancelled=1&done=all$/);
  await expect(page.getByLabel("Filter tasks")).toHaveValue("folio");
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  const flags = page.getByRole("menuitemcheckbox");
  await expect(flags).toHaveCount(3);
  for (const flag of await flags.all()) await expect(flag).toBeChecked();
  await expect(page.getByRole("menuitemradio", { name: "All time" })).toBeChecked();
  await page.getByRole("button", { name: "Projects 1" }).click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitemcheckbox", { name: "Almanac" })).toBeChecked();
  await expect(menu.getByText("Lantern index")).toHaveCount(0);
  await expect(menu.getByText("Print shelf")).toBeVisible();
  await menu.getByText("Almanac").click();
  await expect(menu.getByText("Almanac")).toHaveCount(0);
});

for (const width of [1280, 390]) test.describe(`filter layout at ${width}px`, () => {
  test.use({ viewport: { width, height: 844 }, hasTouch: width === 390 });
  test("many projects fit the toolbar and menus stay inside the viewport", async ({ page }) => {
    await page.getByRole("link", { name: "Tasks", exact: true }).click();
    const bar = page.getByRole("group", { name: "Board filters" });
    const clear = bar.getByRole("button", { name: "Clear filters" });
    await expect(clear).toHaveCount(0);
    const projects = bar.getByRole("button", { name: /^Projects/ });
    const filters = bar.getByRole("button", { name: "Filters", exact: true });
    const search = bar.getByRole("searchbox");
    const tap = async (control: typeof projects) => width === 390 ? control.tap() : control.click();
    const bounds = await Promise.all([search, projects, filters].map(locator => locator.boundingBox()));
    const centers = bounds.map(box => box!.y + box!.height / 2);
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(2);
    for (const trigger of [projects, filters]) {
      await tap(trigger);
      const menu = bar.getByRole("menu");
      await expect(menu).toBeVisible();
      const box = (await menu.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(box.y + box.height).toBeLessThanOrEqual(844);
      const option = menu.getByRole("menuitemcheckbox").first();
      if (width === 390) {
        expect((await option.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        expect((await trigger.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      }
      await tap(option);
      await tap(page.getByRole("heading", { name: "Tasks", exact: true }));
      await expect(menu).toHaveCount(0);
    }
    expect((await bar.boundingBox())!.height).toBeLessThanOrEqual(width === 390 ? 100 : 40);
    await tap(bar.getByRole("button", { name: "Remove No project filter" }));
    await tap(bar.getByRole("button", { name: "Remove On Today only filter" }));
    await expect(clear).toHaveCount(0);
  });
});
