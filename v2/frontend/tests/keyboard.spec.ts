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
    seed(4, "Sort donations", "inbox"), seed(5, "Check inventory", "inbox"),
    { ...seed(6, "Shelve returns", "done", true), project_id: 1, notes: "Annex", completed_at: ago(12) },
    { ...seed(7, "Order labels", "done", true), notes: "Annex", completed_at: ago(2) },
    { ...seed(8, "Audit shelves", "done"), project_id: 2, completed_at: ago(40) },
    { ...seed(9, "Proof title"), parent_id: 1 }, seed(10, "Retire catalog", "cancelled"),
  ];
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    let json: unknown = [];
    if (path === "/api/tasks" && req.method() === "POST") {
      const task = seed(tasks.length + 1, req.postDataJSON().title);
      tasks.push(task); json = task;
    } else if (path === "/api/tasks") json = tasks;
    else if (req.method() === "PATCH") {
      const task = tasks.find((row) => row.id === Number(path.split("/").pop()));
      const { today, ...fields } = req.postDataJSON();
      if (fields.status === "done") fields.completed_at = ago(0);
      json = Object.assign(task!, fields, today === undefined ? {} : { is_today: today });
    } else if (path === "/api/projects") json = ["Library", "Archive"].map((title, i) => ({ id: i + 1, title, status: "active", progress: { done: 0, total: 2, percent: 0 } }));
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
    await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Draft");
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
  await expect(options.getByRole("button", { name: "Inbox" })).toBeFocused();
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
  await page.getByRole("link", { name: "Tasks", exact: true }).click();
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
  const first = card("Sort donations");
  await expect(first).toBeVisible();
  await page.keyboard.press("j"); await expect(first).toBeFocused();
  await page.keyboard.press("k"); await expect(first).toBeFocused();
  await page.keyboard.press("j"); await expect(card("Check inventory")).toBeFocused();
  await page.keyboard.press("]"); await expect(card("Review")).toBeFocused();
  await page.keyboard.press("["); await expect(card("Check inventory")).toBeFocused();
  await page.keyboard.press("k");
  for (const [key, status] of [["l", "To do"], ["ArrowRight", "In progress"], ["l", "Waiting"], ["h", "In progress"], ["ArrowLeft", "To do"]]) {
    await page.keyboard.press(key);
    await expect(page.getByRole("region", { name: status, exact: true }).getByRole("button", { name: /Sort donations/ })).toBeFocused();
  }
  for (const key of ["s", "Control+k"]) {
    await page.keyboard.press(key); await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape"); await expect(first).toBeFocused();
  }
  await first.dispatchEvent("keydown", { key: "l", isComposing: true });
  await expect(page.getByRole("region", { name: "To do" }).getByRole("button", { name: /Sort donations/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Sort donations");
  await page.locator("main").focus();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(page.getByLabel("New task", { exact: true })).toBeEnabled();
  await page.keyboard.press("c"); await page.keyboard.type("Deliver books"); await page.keyboard.press("Enter");
  await expect(page.getByRole("region", { name: "To do" }).getByRole("button", { name: /Deliver books/ })).toBeVisible();
});

test("board filters combine, survive reload and clear back to defaults", async ({ page }) => {
  await page.getByRole("link", { name: "Tasks", exact: true }).click();
  const board = page.getByRole("group", { name: "Task board" });
  const done = board.getByRole("region", { name: "Done", exact: true });
  await expect(done.getByRole("button")).toHaveCount(1);
  await expect(board.getByText("Subtask of Draft")).toHaveCount(0);
  await page.getByLabel("Show subtasks").check();
  await expect(board.getByText("Subtask of Draft")).toBeVisible();
  await page.getByLabel("Show cancelled").check();
  await expect(board.getByText("Retire catalog")).toBeVisible();
  await page.getByLabel("Done window").selectOption("all");
  await expect(done.getByRole("button")).toHaveCount(3);
  await page.getByLabel("Done window").selectOption("30");
  await expect(done.getByRole("button")).toHaveCount(2);
  const projects = page.getByRole("group", { name: "Filter by project" });
  await projects.getByText("Library").click();
  await expect(done.getByRole("button")).toHaveCount(1);
  await projects.getByText("No project").click();
  await page.getByRole("searchbox", { name: "Filter tasks" }).fill("annex");
  await page.getByLabel("On Today only").check();
  const url = page.url();
  await page.reload(); await expect(page).toHaveURL(url);
  await expect(board.getByRole("button")).toHaveCount(2);
  await expect(done.getByText("Shelve returns")).toBeVisible();
  await expect(done.getByText("Order labels")).toBeVisible();
  await expect(projects.getByText("Library")).toHaveAttribute("aria-pressed", "true");
  await expect(projects.getByText("No project")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByLabel("Show subtasks")).toBeChecked();
  await expect(page.getByLabel("Show cancelled")).toBeChecked();
  await expect(page.getByLabel("On Today only")).toBeChecked();
  await expect(page.getByLabel("Done window")).toHaveValue("30");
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
