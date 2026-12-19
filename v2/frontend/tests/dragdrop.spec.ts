import { expect, test, type Locator, type Page } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({ server: { port: 0 }, logLevel: "error" });
  await server.listen();
});
test.afterAll(async () => { await server?.close(); });

const columns = ["todo", "planning", "in_progress", "waiting", "done"];
const title = "Plan the garden bed";
const child = "Order soil";
const column = (page: Page, status: string) => page.locator(`[data-column="${status}"]`);
const card = (page: Page, name = title) => page.getByRole("button", { name: new RegExp("^" + name) });

async function openBoard(page: Page) {
  const names = [title, "Sketch the layout", "Fill the pots", "Check the sprouts", "Label the trays", child];
  const tasks = names.map((name, i) => ({
    id: i + 1, title: name, notes: "", status: columns[i] ?? "todo", project_id: null,
    parent_id: name === child ? 1 : null, is_today: false, completed_at: i === 4 ? new Date().toISOString() : null,
  }));
  const patches: { id: number; body: object }[] = [];
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === "PATCH") {
      const id = Number(path.split("/").pop());
      const body = req.postDataJSON();
      patches.push({ id, body });
      const task = Object.assign(tasks.find((row) => row.id === id)!, body, {
        completed_at: body.status === "done" ? new Date().toISOString() : null,
      });
      return route.fulfill({ json: task });
    }
    const json = path === "/api/tasks" ? tasks : path === "/api/agent-work" ? { waiting_on_dev: [] }
      : path === "/api/from-v1" ? { enabled: false, items: [] } : [];
    await route.fulfill({ json });
  });
  await page.route("**/health", (route) => route.fulfill({ json: { version: "test", schema_version: 6 } }));
  await page.goto(new URL("/tasks", server.resolvedUrls!.local[0]).href);
  await expect(card(page)).toBeVisible();
  return patches;
}

async function center(locator: Locator) {
  const box = (await locator.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function mouseDrag(page: Page, source: Locator, target: Locator) {
  const from = await center(source);
  const to = await center(target);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
}

test("mouse drops change only status and update every column count", async ({ page }) => {
  const patches = await openBoard(page);
  for (const status of [...columns.slice(1), "todo"]) {
    const target = column(page, status);
    await mouseDrag(page, card(page), target.getByRole("heading"));
    await expect(target).toHaveAttribute("data-drag-over", "true");
    await page.mouse.up();
    await expect(page.getByRole("status").filter({ hasText: title })).toContainText(await target.getAttribute("aria-label") ?? "");
    await expect(target.getByRole("button", { name: new RegExp(title) })).toBeVisible();
    for (const key of columns) {
      const count = Number(key !== "todo") + Number(key === status);
      await expect(column(page, key).getByRole("heading").locator("span")).toHaveText(String(count));
    }
  }
  expect(patches).toEqual([...columns.slice(1), "todo"].map((status) => ({ id: 1, body: { status } })));
});

test("status shortcuts pause until a held drag is cancelled", async ({ page }) => {
  const patches = await openBoard(page);
  const source = card(page);
  const target = column(page, "waiting");
  await source.focus();
  await mouseDrag(page, source, target.getByRole("heading"));
  await expect(target).toHaveAttribute("data-drag-over", "true");
  await expect(source).toBeFocused();
  await page.keyboard.press("l");
  expect(patches).toEqual([]);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(page.locator("[data-drag-over]")).toHaveCount(0);
  await expect(column(page, "todo").getByText(title)).toBeVisible();
  expect(patches).toEqual([]);

  await source.press("l");
  await expect(column(page, "planning").getByText(title)).toBeVisible();
  expect(patches).toEqual([{ id: 1, body: { status: "planning" } }]);
});

test("a saved drop survives a failed list refresh", async ({ page }) => {
  const patches = await openBoard(page);
  await page.route("**/api/tasks", (route) => route.fulfill({ status: 503, json: {} }));
  const done = column(page, "done");
  await mouseDrag(page, card(page), done.getByRole("heading"));
  await expect(done).toHaveAttribute("data-drag-over", "true");
  await page.mouse.up();
  await expect(page.getByRole("status").filter({ hasText: "Task moved. Could not refresh the board." })).toBeVisible();
  await expect(done.getByText(title)).toBeVisible();
  await expect(done.getByRole("heading").locator("span")).toHaveText("2");
  await expect(page.getByText("Could not move task", { exact: false })).toHaveCount(0);
  expect(patches).toEqual([{ id: 1, body: { status: "done" } }]);
});

test("a rejected save rolls back the optimistic card and counts", async ({ page }) => {
  await openBoard(page);
  let reject!: () => void;
  const held = new Promise<void>((resolve) => { reject = resolve; });
  await page.route("**/api/tasks/1", async (route) => {
    await held;
    await route.fulfill({ status: 503, json: {} });
  });
  const done = column(page, "done");
  await mouseDrag(page, card(page), done.getByRole("heading"));
  await expect(done).toHaveAttribute("data-drag-over", "true");
  await page.mouse.up();
  try {
    await expect(done.getByText(title)).toBeVisible();
    await expect(done.getByRole("heading").locator("span")).toHaveText("2");
    await expect(column(page, "todo").getByRole("heading").locator("span")).toHaveText("0");
  } finally { reject(); }
  await expect(page.getByRole("status").filter({ hasText: "Could not move task" })).toBeVisible();
  await expect(column(page, "todo").getByText(title)).toBeVisible();
  for (const key of ["done", "todo"]) await expect(column(page, key).getByRole("heading").locator("span")).toHaveText("1");
});

test("dropping on the source or in an editor and dragging from an editor send no request", async ({ page }) => {
  const patches = await openBoard(page);
  const source = card(page);
  const target = column(page, "planning");
  await mouseDrag(page, source, column(page, "todo").getByRole("heading"));
  await expect(column(page, "todo")).toHaveAttribute("data-drag-over", "true");
  await page.mouse.up();
  // Put editing surfaces inside cards/columns to exercise hit-testing on both ends.
  await target.evaluate((el) => {
    const editor = document.createElement("textarea");
    editor.setAttribute("aria-label", "Draft note");
    el.append(editor);
  });
  await mouseDrag(page, source, page.getByLabel("Draft note"));
  await expect(page.locator("[data-drag-over]")).toHaveCount(0);
  await page.mouse.up();
  await source.evaluate((el) => {
    const editor = document.createElement("span");
    editor.contentEditable = "true";
    editor.textContent = "Garden notes";
    el.append(editor);
  });
  await mouseDrag(page, source.getByText("Garden notes"), target.getByRole("heading"));
  await expect(page.locator("[data-drag-over]")).toHaveCount(0);
  await page.mouse.up();
  await expect(column(page, "todo").getByText(title)).toBeVisible();
  expect(patches).toEqual([]);
});

test("a subtask drop leaves its parent in place", async ({ page }) => {
  const patches = await openBoard(page);
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: "Show subtasks" }).click();
  await page.keyboard.press("Escape");
  const target = column(page, "waiting");
  await mouseDrag(page, card(page, child), target.getByRole("heading"));
  await expect(target).toHaveAttribute("data-drag-over", "true");
  await page.mouse.up();
  await expect(target.getByText(child, { exact: true })).toBeVisible();
  await expect(column(page, "todo").getByText(title, { exact: true })).toBeVisible();
  expect(patches).toEqual([{ id: 6, body: { status: "waiting" } }]);
});

for (const [device, viewport] of [
  ["phone", { width: 390, height: 844 }],
  ["tablet", { width: 768, height: 1024 }],
] as const) test.describe(device, () => {
  test.use({ hasTouch: true, isMobile: true, viewport });

  test("the grip moves the card and a plain swipe scrolls the board", async ({ page }) => {
    const patches = await openBoard(page);
    await page.getByRole("button", { name: "Board", exact: true }).click();
    const board = page.getByRole("group", { name: "Task board" });
    await card(page).scrollIntoViewIfNeeded();
    const client = await page.context().newCDPSession(page);
    async function touch(type: "touchStart" | "touchMove" | "touchEnd", x = 0, y = 0) {
      await client.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
    }
    const from = await center(card(page).locator("[data-drag-handle]"));
    const target = column(page, "planning");
    const to = await center(target.getByRole("heading"));
    await touch("touchStart", from.x, from.y);
    await touch("touchMove", from.x + 10, from.y);
    await touch("touchMove", to.x, to.y);
    await expect(target).toHaveAttribute("data-drag-over", "true");
    await touch("touchEnd");
    await expect(target.getByText(title)).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: title })).toContainText("Planning");

    const before = await board.evaluate((el) => el.scrollLeft);
    const start = await center(card(page).getByText(title));
    await touch("touchStart", start.x, start.y);
    for (let dx = 20; dx <= 140; dx += 20) await touch("touchMove", start.x - dx, start.y);
    await touch("touchEnd");
    await expect.poll(() => board.evaluate((el) => el.scrollLeft)).toBeGreaterThan(before);
    await expect(target.getByText(title)).toHaveCount(1);
    expect(patches).toEqual([{ id: 1, body: { status: "planning" } }]);
  });
});
