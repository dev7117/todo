import { expect, test, type Page } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({ server: { port: 0 }, logLevel: "error" });
  await server.listen();
});
test.afterAll(async () => { await server?.close(); });

test.beforeEach(async ({ page }) => {
  const tasks = ["Draft", "Review", "Publish"].map((title, i) => ({
    id: i + 1, title, status: "todo", parent_id: null, notes: "", project_id: null, is_today: false,
  }));
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    let json: unknown = [];
    if (path === "/api/tasks") json = tasks;
    else if (req.method() === "PATCH") {
      const task = tasks.find((row) => row.id === Number(path.split("/").pop()));
      const { today, ...fields } = req.postDataJSON();
      json = Object.assign(task!, fields, today === undefined ? {} : { is_today: today });
    } else if (path === "/api/projects") json = [{ id: 1, title: "Library", status: "active", progress: { done: 0, total: 2, percent: 0 } }];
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
  await page.keyboard.type(label);
  await page.keyboard.press("Enter");
}

test("editing, composition, native selects and open dialogs own their keys", async ({ page }) => {
  const keys = "jkxsc/?";
  await page.keyboard.press("/");
  await page.keyboard.type(keys);
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("searchbox")).toHaveValue(keys);
  const row = page.getByRole("button", { name: "Edit Draft" });
  await row.focus();
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["j", "x", "s", "?", "c", "/"])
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
  for (const key of ["j", "x", "ArrowDown", "x", "s"]) await page.keyboard.press(key);
  await page.keyboard.type("waiting"); await page.keyboard.press("Enter");
  const second = page.getByRole("button", { name: "Edit Review, selected" });
  await expect(second).toBeFocused();
  await command(page, "Move to project");
  await expect(page.getByRole("dialog")).toHaveAccessibleName("Move to project");
  await page.keyboard.type("Library"); await page.keyboard.press("Enter");
  await expect(second).toBeFocused();
  for (const title of ["Draft", "Review"]) {
    await expect(page.getByLabel("Status for " + title)).toHaveValue("waiting");
    await expect(page.getByLabel("Project for " + title)).toHaveValue("1");
  }
  await expect(page.getByLabel("Project for Publish")).toHaveValue("");
  for (const [label, value] of [["Set Today", "true"], ["Clear Today", "false"]]) {
    await command(page, label);
    await expect(second).toBeFocused();
    for (const title of ["Draft", "Review"])
      await expect(page.getByLabel("Today for " + title)).toHaveAttribute("aria-pressed", value);
  }
  await page.keyboard.press("Escape"); await page.keyboard.press("k");
  await command(page, "Add subtask");
  await expect(page.getByLabel("New subtask for Draft")).toBeFocused();
  await page.keyboard.press("Escape");
  await command(page, "Quick add");
  await expect(page.getByLabel("New task", { exact: true })).toBeFocused();
  await page.getByRole("button", { name: "Edit Review", exact: true }).focus();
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
