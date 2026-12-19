import { expect, test, type Page } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";
import { readFileSync } from "node:fs";

import { normalAlarm } from "./alarm-fixture";

const fixture = JSON.parse(readFileSync(new URL("../../tests/fixtures/morning.json", import.meta.url), "utf8"));

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({ server: { port: 0 }, logLevel: "error" });
  await server.listen();
});
test.afterAll(async () => { await server?.close(); });

type Response = { payload: unknown; status: string; age?: number };
async function open(page: Page, response: Response | Promise<Response>, path = "today") {
  // The UTC date has rolled over, but it is still December 5 in Detroit.
  await page.clock.setFixedTime(new Date("2026-12-06T02:00:00Z"));
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    const tasks = ["Pack supplies", "Check proofs", "Later"].map((title, i) =>
      ({ id: i + 1, title, status: "todo", notes: "", today_on: i < 2 ? "2026-12-04" : null,
        is_today: i < 2, project_id: null, parent_id: null }));
    const json = path === "/api/briefing/morning" ? await response : path === "/api/tasks" ? tasks
      : path === "/api/alarm" ? { status: "ok", states: normalAlarm, next_day: "tomorrow" }
      : path === "/api/agent-work" ? { waiting_on_dev: [] } : [];
    return route.fulfill({ json });
  });
  await page.route("**/health", route => route.fulfill({ json: { version: "test", schema_version: 6 } }));
  await page.goto(new URL(path, server.resolvedUrls!.local[0]).href);
  await expect(page.getByRole("button", { name: "Edit Pack supplies" })).toBeVisible();
}

test("decisions, task keyboard scope, alerts and topic stories", async ({ page }) => {
  await open(page, { status: "ok", payload: fixture });
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Today");
  const headings = page.locator("main h2");
  await expect(headings).toHaveCount(4);
  for (const [i, name] of ["Alarm", "Meetings", "Waiting on your yes", "Briefing"].entries()) {
    await expect(headings.nth(i)).toHaveAccessibleName(name);
  }
  await expect(page.getByRole("region", { name: "Waiting on your yes" }).getByRole("listitem").first()).toContainText("7 days waiting");
  await expect(page.getByText(/Stale edition/)).toHaveCount(0);
  await expect(page.locator("main h3")).toHaveText(["Alerts", "Field notes", "In the workshop"]);
  const linked = fixture.alerts[0], plain = [fixture.alerts[1], fixture.topics[0].stories[1]];
  await expect(page.getByRole("link", { name: linked.title })).toHaveAttribute("href", linked.link!);
  for (const item of plain) {
    await expect(page.getByText(item.title, { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: item.title })).toHaveCount(0);
  }
  await expect(page.getByText("Workshops · Workshop Desk · Town Ledger · Unread · Saved")).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit Later" })).toHaveCount(0);
  const first = page.getByRole("button", { name: "Edit Pack supplies" });
  await page.keyboard.press("j");
  await expect(first).toBeFocused();
  await page.keyboard.press("j");
  await expect(page.getByRole("button", { name: "Edit Check proofs" })).toBeFocused();
  await page.keyboard.press("k");
  await expect(first).toBeFocused();
  await page.keyboard.press("/");
  await page.keyboard.type("jkxsc/?");
  await expect(page.getByRole("searchbox")).toHaveValue("jkxsc/?");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

for (const [status, note] of [["unconfigured", "Briefing not configured."], ["unavailable", "Briefing unavailable. No cached copy yet."]]) {
  test(status + " keeps Today available", async ({ page }) => {
    await open(page, { status, payload: null });
    await expect(page.getByText(note)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Waiting on your yes" })).toHaveCount(0);
  });
}

test("cached edition, stale date, source receipts and truncation are independent", async ({ page }) => {
  const payload = structuredClone(fixture);
  payload.edition.date = "2026-12-04";
  Object.assign(payload.sources, { missing: ["Weather Desk"], invalid: ["Night Watch"] });
  payload.decisions.truncated = payload.alerts_truncated = payload.topics[0].truncated = true;
  payload.topics_truncated = true;
  await open(page, { status: "stale-cache", age: 185, payload });
  for (const content of [/last good copy, fetched 3 minutes ago/, /Stale edition · 2026-12-04/,
    "Missing sources: Weather Desk", "Invalid sources: Night Watch", fixture.alerts[0].title]) {
    await expect(page.getByText(content)).toBeVisible();
  }
  await expect(page.getByText("More not shown.", { exact: true })).toHaveCount(4);
  await expect(page.getByRole("region", { name: "Field notes" }).getByText("More not shown.", { exact: true })).toBeVisible();
  await expect(page.getByText("Topics · More not shown.", { exact: true })).toBeVisible();
});

test("only the topic grid is truncated", async ({ page }) => {
  await open(page, { status: "ok", payload: { ...fixture, topics_truncated: true } });
  await expect(page.getByText("More not shown.", { exact: true })).toHaveCount(1);
  await expect(page.getByText("Topics · More not shown.", { exact: true })).toBeVisible();
});

test("a failed Todo refresh keeps the previous Briefing snapshot", async ({ page }) => {
  await open(page, { status: "ok", payload: fixture });
  const story = page.getByText(fixture.topics[0].stories[1].title, { exact: true });
  await expect(story).toBeVisible();
  await page.route("**/api/briefing/morning", route => route.fulfill({ status: 503 }), { times: 1 });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const notice = page.getByText("Couldn’t refresh Briefing. Showing the previous snapshot.");
  await expect(notice).toBeVisible();
  await expect(story).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(notice).toHaveCount(0);
});

test("one click clears the pressed Today toggle on a carried task", async ({ page }) => {
  await open(page, { status: "ok", payload: fixture });
  const toggle = page.getByRole("button", { name: "Today for Pack supplies" });
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await page.route("**/api/tasks/1", route => route.fulfill({ json: {
    id: 1, title: "Pack supplies", status: "todo", project_id: null, parent_id: null, today_on: null, is_today: false,
  } }));
  const patch = page.waitForRequest(req => req.method() === "PATCH" && req.url().endsWith("/api/tasks/1"));
  await toggle.click();
  expect((await patch).postDataJSON()).toEqual({ today: false });
  await expect(toggle).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Today for Check proofs" })).toBeVisible();
});

test("quick add schedules the new task for Today", async ({ page }) => {
  await open(page, { status: "ok", payload: fixture });
  await page.keyboard.press("c");
  const input = page.getByRole("textbox", { name: "New task" });
  await expect(input).toBeFocused();
  await input.fill("Order binding samples");
  const posted = page.waitForRequest(req => new URL(req.url()).pathname === "/api/tasks" && req.method() === "POST");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  expect((await posted).postDataJSON()).toEqual({ title: "Order binding samples", today: true });
});

for (const flag of [false, undefined]) {
  test(`a truncated last topic with topics_truncated ${flag === undefined ? "absent" : "false"}`, async ({ page }) => {
    const payload = structuredClone(fixture);
    payload.topics.at(-1).truncated = true;
    payload.topics_truncated = flag;
    await open(page, { status: "ok", payload });
    await expect(page.getByRole("region", { name: "In the workshop" }).getByText("More not shown.", { exact: true })).toBeVisible();
    await expect(page.getByText("Topics · More not shown.", { exact: true })).toHaveCount(0);
  });
}

for (const feed of ["missing", "not_expected"]) {
  test("Sage feed " + feed + " and optional alerts", async ({ page }) => {
    const { alerts, alerts_truncated, ...payload } = fixture;
    await open(page, { status: "ok", payload: { ...payload, decisions: { feed, items: [], truncated: false } } });
    if (feed === "missing") await expect(page.getByText("Sage’s list didn’t arrive.")).toBeVisible();
    else await expect(page.getByText("Sage’s list didn’t arrive.")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Waiting on your yes" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Alerts" })).toHaveCount(0);
    await expect(page.getByText(payload.topics[0].stories[1].title)).toBeVisible();
  });
}

test("no edition yet", async ({ page }) => {
  await open(page, { status: "ok", payload: { ...fixture, edition: null,
    sources: { expected: [], received: [], missing: [], invalid: [] },
    decisions: { feed: "not_expected", items: [], truncated: false }, topics: [], alerts: [] } });
  await expect(page.getByText("No briefing yet.")).toBeVisible();
  await expect(page.getByText(/Stale edition/)).toHaveCount(0);
});

test("a received empty decision list leaves only tasks and news", async ({ page }) => {
  await open(page, { status: "ok", payload: { ...fixture, decisions: { ...fixture.decisions, items: [] } } });
  await expect(page.getByRole("heading", { name: "Briefing" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Waiting on your yes" })).toHaveCount(0);
});

test("Morning links redirect to Today and select its navigation item", async ({ page }) => {
  await open(page, { status: "ok", payload: fixture }, "morning?status=todo");
  await expect(page).toHaveURL(/\/today\?status=todo$/);
  const nav = page.getByRole("navigation");
  await expect(nav.getByRole("link", { name: "Morning" })).toHaveCount(0);
  await expect(nav.getByRole("link", { name: "Today" })).toHaveAttribute("aria-current", "page");
});

for (const width of [1440, 390]) {
  test(`unconfigured note leaves the task list in place at width ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    let resolve!: (response: Response) => void;
    const pending = new Promise<Response>(done => { resolve = done; });
    await open(page, pending);
    await expect(page.getByText("Loading Briefing…")).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const tasks = page.getByRole("region", { name: "Active tasks" });
    const before = (await tasks.boundingBox())!;
    resolve({ status: "unconfigured", payload: null });
    const note = page.getByText("Briefing not configured.");
    await expect(note).toBeVisible();
    expect(await tasks.boundingBox()).toEqual(before);
    const box = (await note.boundingBox())!;
    if (width === 390) expect(box.y).toBeGreaterThanOrEqual(before.y + before.height);
    else expect(box.x).toBeGreaterThanOrEqual(before.x + before.width);
  });
}

test("read tolerance, optional count and non-dismissible decisions", async ({ page }) => {
  const payload = structuredClone(fixture);
  payload.alerts[0].read = true;
  await open(page, { status: "ok", payload });
  await expect(page.getByText(fixture.alerts[0].title, { exact: true })).toHaveCount(0);
  await expect(page.getByText(fixture.topics[0].stories[0].title, { exact: true })).toHaveCount(0);
  await expect(page.getByText(/\d+ hidden/)).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Waiting on your yes" }).getByRole("button")).toHaveCount(0);
});

test("X removes immediately, rolls back on failure, then updates hidden count", async ({ page }) => {
  await open(page, { status: "ok", payload: { ...fixture, read_count: 4 } });
  await expect(page.getByText("4 hidden", { exact: true })).toBeVisible();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  await page.route("**/api/briefing/digests/kiln/state", async route => {
    expect(route.request().method()).toBe("PATCH");
    expect(route.request().postDataJSON()).toEqual({ read: true });
    await pending;
    await route.fulfill({ status: 502 });
  }, { times: 1 });
  const dismiss = page.getByRole("button", { name: `Mark ${fixture.alerts[0].title} read`, exact: true });
  await dismiss.click();
  await expect(dismiss).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Alerts", exact: true })).toBeFocused();
  finish();
  await expect(dismiss).toBeVisible();
  await expect(page.getByText("0 marked read; 1 failed. Try again.")).toBeVisible();
  await expect(page.getByText("4 hidden", { exact: true })).toBeVisible();
  await page.route("**/api/briefing/digests/kiln/state", route => route.fulfill({ json: { read: true } }));
  await dismiss.click();
  await expect(page.getByText("1 marked read.", { exact: true })).toBeVisible();
  await expect(dismiss).toHaveCount(0);
  await expect(page.getByText("5 hidden", { exact: true })).toBeVisible();
});

test("mark all restores only failed items and retries visible ids", async ({ page }) => {
  await open(page, { status: "ok", payload: fixture });
  await page.route("**/api/briefing/read-section", async route => {
    expect(route.request().postDataJSON()).toEqual({ section: "alerts", ids: ["kiln", "bridge"] });
    await route.fulfill({ json: { succeeded: ["kiln"], failed: ["bridge"] } });
  }, { times: 1 });
  const all = page.getByRole("button", { name: "Mark all Alerts read" });
  await all.click();
  await expect(page.getByText("1 marked read; 1 failed. Try again.")).toBeVisible();
  await expect(page.getByText(fixture.alerts[0].title, { exact: true })).toHaveCount(0);
  await expect(page.getByText(fixture.alerts[1].title, { exact: true })).toBeVisible();
  await page.route("**/api/briefing/read-section", async route => {
    expect(route.request().postDataJSON()).toEqual({ section: "alerts", ids: ["bridge"] });
    await route.fulfill({ json: { succeeded: ["bridge"], failed: [] } });
  });
  await all.click();
  await expect(all).toBeDisabled();
  await expect(page.getByRole("region", { name: "Alerts", exact: true }).getByText("No unread items.")).toBeVisible();
});

test("collapse and keyboard order persist, new sections keep feed order", async ({ page }) => {
  await open(page, { status: "ok", payload: fixture });
  const toggle = page.getByRole("button", { name: "Alerts", exact: true });
  await toggle.focus(); await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toBeFocused();
  await expect(page.getByText(fixture.alerts[0].title, { exact: true })).toBeHidden();
  const handle = page.getByRole("button", { name: "Reorder In the workshop" });
  await handle.focus(); await page.keyboard.press("ArrowUp"); await page.keyboard.press("ArrowUp");
  await expect(handle).toBeFocused();
  await expect(page.locator("main h3")).toHaveText(["In the workshop", "Alerts", "Field notes"]);
  await expect(page.getByText("In the workshop moved to position 1 of 3.")).toBeVisible();
  await page.reload();
  await expect(page.locator("main h3")).toHaveText(["In the workshop", "Alerts", "Field notes"]);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await page.evaluate(() => localStorage.setItem("todo-v2-briefing-sections", JSON.stringify({ order: ["studio", "gone"], collapsed: ["alerts"] })));
  await page.reload();
  await expect(page.locator("main h3")).toHaveText(["In the workshop", "Alerts", "Field notes"]);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText(fixture.alerts[0].title, { exact: true })).toBeVisible();
});

test("drag reorder persists and corrupt preferences fall back safely", async ({ page }) => {
  await open(page, { status: "ok", payload: fixture });
  await page.evaluate(() => localStorage.setItem("todo-v2-briefing-sections", "invalid"));
  await page.reload();
  for (const name of ["Alerts", "Field notes", "In the workshop"]) await page.getByRole("button", { name, exact: true }).click();
  const from = (await page.getByRole("button", { name: "Reorder In the workshop" }).boundingBox())!;
  const to = (await page.getByRole("button", { name: "Reorder Alerts", exact: true }).boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
  await page.mouse.up();
  await expect(page.locator("main h3")).toHaveText(["In the workshop", "Alerts", "Field notes"]);
  await page.reload();
  await expect(page.locator("main h3")).toHaveText(["In the workshop", "Alerts", "Field notes"]);
});

for (const width of [1440, 390]) test(`Today and Briefing alignment at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await open(page, { status: "ok", payload: { ...fixture, read_count: 3 } });
  const today = (await page.getByRole("heading", { name: "Today", exact: true }).boundingBox())!;
  const briefing = (await page.getByRole("heading", { name: "Briefing", exact: true }).boundingBox())!;
  const tasks = (await page.getByRole("region", { name: "Active tasks" }).boundingBox())!;
  if (width === 1440) {
    const card = page.getByRole("region", { name: "Alarm", exact: true });
    const alarm = (await card.boundingBox())!;
    const add = page.getByLabel("New task");
    const addBefore = (await add.boundingBox())!;
    expect(Math.abs(today.y - alarm.y)).toBeLessThanOrEqual(4);
    const meetings = (await page.getByRole("region", { name: "Meetings", exact: true }).boundingBox())!;
    expect([meetings.x, meetings.width, meetings.height]).toEqual([alarm.x, alarm.width, alarm.height]);
    expect(meetings.y).toBeGreaterThanOrEqual(alarm.y + alarm.height);
    expect(meetings.y - alarm.y - alarm.height).toBe(8);
    expect(Math.abs(briefing.y - addBefore.y - meetings.height - 8)).toBeLessThanOrEqual(4);
    expect(alarm.x).toBeGreaterThan(tasks.x + tasks.width);
    expect(briefing.x).toBeGreaterThan(tasks.x + tasks.width);
    expect(briefing.y).toBeGreaterThanOrEqual(alarm.y + alarm.height);
    const alerts = (await page.getByRole("heading", { name: "Alerts", exact: true }).boundingBox())!;
    expect(alerts.y).toBeGreaterThanOrEqual(briefing.y + briefing.height);
    await card.getByRole("button", { expanded: false }).click();
    const expanded = (await card.boundingBox())!;
    const news = (await page.getByRole("complementary", { name: "Briefing news" }).boundingBox())!;
    expect(expanded.height).toBeGreaterThan(alarm.height);
    expect(news.y).toBeGreaterThanOrEqual(expanded.y + expanded.height);
    expect(Math.min(expanded.x, news.x)).toBeGreaterThan(Math.max(tasks.x + tasks.width, addBefore.x + addBefore.width));
    expect(await add.boundingBox()).toEqual(addBefore);
    expect(await page.getByRole("region", { name: "Active tasks" }).boundingBox()).toEqual(tasks);
  } else {
    expect(today.y).toBeLessThan(tasks.y);
    expect(briefing.y).toBeGreaterThan(tasks.y + tasks.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
});

test("phone puts Quick Add above compact summaries, active tasks and Briefing", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, { status: "ok", payload: fixture });
  const regions = [
    page.getByRole("heading", { name: "Today", exact: true }),
    page.getByLabel("New task"),
    page.getByRole("region", { name: "Alarm", exact: true }),
    page.getByRole("region", { name: "Meetings", exact: true }),
    page.getByRole("button", { name: /Decisions/, expanded: false }),
    page.getByRole("region", { name: "Active tasks" }),
    page.getByRole("complementary", { name: "Briefing news" }),
  ];
  await expect(page.getByRole("heading", { name: "Briefing", exact: true })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  for (let i = 1; i < regions.length; i++) {
    const previous = regions[i - 1];
    const current = regions[i];
    const before = (await previous.boundingBox())!;
    expect((await current.boundingBox())!.y).toBeGreaterThanOrEqual(before.y + before.height);
    expect(await previous.evaluate((node, next) => Boolean(node.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING),
      await current.elementHandle())).toBe(true);
  }
});
