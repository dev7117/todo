import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";

import { normalAlarm } from "./alarm-fixture";
import type { Decision } from "../src/lib/decisions";

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({ server: { port: 0 }, logLevel: "error" });
  await server.listen();
});
test.afterAll(async () => { await server?.close(); });

// A 1×1 PNG stands in for every screenshot.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const img = (name: string) => `https://images.example.invalid/${name}.png`;
function decision(id: string, title: string, days: number, extra: Partial<Decision> = {}): Decision {
  return {
    id, key: id, title, link: null, waiting_since: `2026-12-0${5 - Math.min(days, 4)}`, days_waiting: days,
    agent: null, project: null, pr_number: null, pr_url: null, before_image_url: null, after_image_url: null,
    images: [], answer: null, ...extra,
  };
}
const visual = decision("todo-184", "Bring tasks to the top of Today", 3, {
  agent: "Shipwright", project: "Todo", pr_number: 184, pr_url: "https://github.example.invalid/acme/todo/pull/184",
  before_image_url: img("before"), after_image_url: img("after"),
});
const gallery = decision("deck-72", "Add “See all” to latest uploads", 2, {
  agent: "Scout", project: "MediaDeck", pr_number: 72,
  images: [{ url: img("phone"), label: "Phone" }, { url: img("tablet"), label: null }],
});
const plain = decision("venue", "Choose the winter workshop venue", 1, { project: "Winter fair" });
const feed = (items: Decision[], extra = {}) => ({ status: "ok", feed: "received", items, truncated: false, webhook_configured: true, ...extra });

type Options = { decisions?: object; path?: string; width?: number; height?: number; broken?: string[] };
async function open(page: Page, options: Options = {}) {
  const requests: Request[] = [];
  if (options.width) await page.setViewportSize({ width: options.width, height: options.height ?? 900 });
  // 8:40 AM in Detroit on the bar's day, so the 9:00 meeting is next.
  await page.clock.setFixedTime(new Date("2026-12-07T13:40:00Z"));
  page.on("request", request => requests.push(request));
  await page.route("**/images.example.invalid/**", route => options.broken?.some(name => route.request().url().includes(name))
    ? route.fulfill({ status: 404 }) : route.fulfill({ body: png, contentType: "image/png" }));
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    const tasks = ["Pack supplies", "Check proofs", "Later", "Shipped labels"].map((title, i) =>
      ({ id: i + 1, title, status: i === 3 ? "done" : "todo", notes: "", today_on: i === 2 ? null : "2026-12-06",
        is_today: i !== 2, project_id: null, parent_id: null, completed_at: i === 3 ? "2026-12-07T13:00:00Z" : null }));
    const json = path === "/api/decisions" ? options.decisions ?? feed([visual, gallery, plain])
      : path === "/api/tasks" ? tasks
      : path === "/api/alarm" ? { status: "ok", states: normalAlarm, next_day: "tomorrow" }
      : path === "/api/bar" ? { tz: "America/Detroit", day: "2026-12-07" }
      : path === "/api/meetings" ? [{ id: 1, title: "Platform standup", start_at: "2026-12-07T14:00:00Z", end_at: "2026-12-07T14:30:00Z", all_day: false, hidden: false }]
      : path === "/api/agent-work" ? { waiting_on_dev: [] } : [];
    return route.fulfill({ json });
  });
  await page.route("**/health", route => route.fulfill({ json: { version: "test", schema_version: 12 } }));
  await page.goto(new URL(options.path ?? "today", server.resolvedUrls!.local[0]).href);
  await expect(page.getByRole("button", { name: "Edit Pack supplies" })).toBeVisible();
  return requests;
}
const box = async (locator: Locator) => (await locator.boundingBox())!;
const tasksRegion = (page: Page) => page.getByRole("region", { name: "Tasks", exact: true });
const decisionsRegion = (page: Page) => page.getByRole("region", { name: "Waiting on your yes" });
const meetingsRegion = (page: Page) => page.getByRole("region", { name: "Meetings", exact: true });
const card = (page: Page, title: string) => page.getByRole("article", { name: title });

for (const [width, height] of [[1280, 800], [884, 1100], [390, 844]]) {
  test(`Tasks is the first section and full width at ${width}×${height}`, async ({ page }) => {
    const requests = await open(page, { width, height });
    await page.evaluate(() => document.fonts.ready);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Good morning");
    const content = await page.locator("main").evaluate(main => {
      const style = getComputedStyle(main);
      const rect = main.getBoundingClientRect();
      return { left: rect.left + parseFloat(style.paddingLeft), width: main.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) };
    });
    const tasks = await box(tasksRegion(page));
    expect(Math.abs(tasks.x - content.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(tasks.width - content.width)).toBeLessThanOrEqual(1);
    // Glance strip above; Tasks next; decisions and meetings below.
    const glance = [page.getByRole("group", { name: "Next meeting" }), page.getByRole("group", { name: "Today's tasks" }),
      page.getByRole("region", { name: "Next alarm" })];
    for (const tile of glance) {
      const rect = await box(tile);
      expect(rect.y + rect.height).toBeLessThanOrEqual(tasks.y);
    }
    const decisions = await box(decisionsRegion(page));
    const meetings = await box(meetingsRegion(page));
    expect(decisions.y).toBeGreaterThanOrEqual(tasks.y + tasks.height);
    expect(meetings.y).toBeGreaterThanOrEqual(tasks.y + tasks.height);
    const sections = await page.locator("main section[aria-labelledby], main section[aria-label]").evaluateAll(nodes =>
      nodes.filter(node => !node.parentElement?.closest("main section")).map(node => node.getAttribute("aria-labelledby") ?? node.getAttribute("aria-label")));
    expect(sections.indexOf("today-tasks-title")).toBeLessThan(sections.indexOf("decisions-title"));
    expect(sections.indexOf("today-tasks-title")).toBeLessThan(sections.indexOf("meetings-title"));
    if (width >= 884) expect(meetings.x).toBeGreaterThanOrEqual(decisions.x + decisions.width);
    else expect(meetings.y).toBeGreaterThanOrEqual(decisions.y + decisions.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    // Briefing news is gone from Today, and Today no longer asks for it.
    await expect(page.getByText(/Briefing/)).toHaveCount(0);
    expect(requests.some(request => request.url().includes("/api/briefing/"))).toBe(false);
  });
}

test("glance strip summarizes the next meeting, today's tasks and the alarm", async ({ page }) => {
  await open(page);
  const meeting = page.getByRole("group", { name: "Next meeting" });
  await expect(meeting).toContainText("Platform standup");
  await expect(meeting).toContainText("In 20 min");
  await expect(meeting).toContainText("9:00 AM – 9:30 AM");
  const tasks = page.getByRole("group", { name: "Today's tasks" });
  await expect(tasks).toContainText("2 open");
  await expect(tasks).toContainText("1 of 3 complete");
  await expect(tasks.getByRole("img", { name: "33% of today's tasks complete" })).toBeVisible();
  const alarm = page.getByRole("region", { name: "Next alarm" });
  await expect(alarm.getByRole("button", { expanded: false })).toHaveAccessibleName("Next alarm 6:45 AM Tomorrow · Weekdays");
  await expect(alarm.getByRole("switch", { name: "Weekday alarm" })).toBeChecked();
  await expect(page.getByLabel("Current time 8:40 AM")).toBeVisible();
});

test("decision cards show before/after pairs, galleries and a clean metadata fallback", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("navigation").getByRole("link", { name: /Decisions/ })).toContainText("3");
  const pair = card(page, visual.title);
  await expect(pair.getByRole("button", { name: "Expand before screenshot" })).toBeVisible();
  await expect(pair.getByRole("button", { name: "Expand after screenshot" })).toBeVisible();
  await expect(pair).toContainText("Shipwright · Todo #184");
  await expect(pair).toContainText("3 days waiting");
  await expect(pair.getByText("Approval wakes Shipwright to merge #184.")).toBeVisible();
  await expect(pair.getByRole("link", { name: "Todo #184" })).toHaveAttribute("href", visual.pr_url!);
  await expect(pair.getByRole("button", { name: "Move forward" })).toBeVisible();
  const photos = card(page, gallery.title);
  await expect(photos.getByRole("img")).toHaveCount(2);
  await expect(photos.getByRole("button", { name: "Expand phone screenshot" })).toBeVisible();
  await expect(photos.getByRole("button", { name: "Expand image 2 screenshot" })).toBeVisible();
  const fallback = card(page, plain.title);
  await expect(fallback.getByRole("img")).toHaveCount(0);
  await expect(fallback.locator("figure")).toHaveCount(0);
  await expect(fallback.getByRole("definition")).toContainText(["Winter fair", "Dec 4"]);
  await expect(fallback.getByText(/Approval wakes/)).toHaveCount(0);
  // Oldest first.
  await expect(decisionsRegion(page).getByRole("article")).toHaveCount(3);
  await expect(decisionsRegion(page).getByRole("heading", { level: 3 })).toHaveText([visual.title, gallery.title, plain.title]);
});

test("a broken screenshot disappears instead of showing a broken image", async ({ page }) => {
  await open(page, { decisions: feed([{ ...visual, after_image_url: img("missing") },
    { ...plain, before_image_url: img("gone"), after_image_url: img("lost") }]), broken: ["missing", "gone", "lost"] });
  const pair = card(page, visual.title);
  await expect(pair.getByRole("img")).toHaveCount(1);
  await expect(pair.getByRole("button", { name: "Expand after screenshot" })).toHaveCount(0);
  const both = card(page, plain.title);
  await expect(both.getByRole("img")).toHaveCount(0);
  await expect(both.getByRole("definition").first()).toHaveText("Winter fair");
});

test("screenshots open in a lightbox by click or keyboard and close on Escape or click", async ({ page }) => {
  await open(page, { width: 884, height: 1100 });
  const trigger = card(page, visual.title).getByRole("button", { name: "Expand after screenshot" });
  await trigger.click();
  const box = page.getByRole("dialog", { name: `After: ${visual.title}` });
  await expect(box).toBeVisible();
  await expect(box.getByRole("img", { name: `After screenshot for ${visual.title}` })).toHaveAttribute("src", img("after"));
  await expect(box.getByRole("button", { name: "Close screenshot" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(box).toBeHidden();
  await expect(trigger).toBeFocused();
  // Shortcuts stay quiet while it is open.
  await trigger.press("Enter");
  await expect(box).toBeVisible();
  await page.keyboard.press("j");
  await expect(box).toBeVisible();
  await box.getByRole("img").click();
  await expect(box).toBeHidden();
  await card(page, visual.title).getByRole("button", { name: "Expand before screenshot" }).click();
  await expect(page.getByRole("dialog", { name: `Before: ${visual.title}` })).toBeVisible();
  await page.getByRole("button", { name: "Close screenshot" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("Move forward disables the card while sending, then shows delivery", async ({ page }) => {
  await open(page);
  let release!: () => void;
  const held = new Promise<void>(done => { release = done; });
  const posts: unknown[] = [];
  await page.route("**/api/decisions/todo-184/action", async route => {
    posts.push(route.request().postDataJSON());
    await held;
    await route.fulfill({ json: { decision_id: "todo-184", action: "move_forward", note: null, delivery: "delivered",
      recorded_at: "2026-12-07T13:41:00Z", message: "Sent. Shipwright has your answer." } });
  });
  const pair = card(page, visual.title);
  await pair.getByRole("button", { name: "Move forward" }).click();
  await expect(pair.getByRole("button", { name: "Move forward" })).toBeDisabled();
  await expect(pair.getByRole("button", { name: "Request changes" })).toBeDisabled();
  await expect(pair.getByRole("button", { name: "Drop" })).toBeDisabled();
  await expect(pair.getByRole("status")).toHaveText("Sending…");
  release();
  await expect(pair.getByRole("status")).toContainText("Moved forward");
  await expect(pair.getByRole("status")).toContainText("Sent. Shipwright has your answer.");
  await expect(pair.getByRole("button", { name: "Move forward" })).toHaveCount(0);
  expect(posts).toEqual([{ action: "move_forward" }]);
  await expect(page.getByRole("navigation").getByRole("link", { name: /Decisions/ })).toContainText("2");
  await pair.getByRole("button", { name: "Change" }).click();
  await expect(pair.getByRole("button", { name: "Move forward" })).toBeEnabled();
});

test("Request changes sends an optional note; an unconfigured webhook records locally", async ({ page }) => {
  await open(page);
  const posts: unknown[] = [];
  await page.route("**/api/decisions/deck-72/action", async route => {
    const body = route.request().postDataJSON();
    posts.push(body);
    await route.fulfill({ json: { decision_id: "deck-72", ...body, note: body.note ?? null, delivery: "not_configured",
      recorded_at: "2026-12-07T13:41:00Z", message: "Recorded locally; decision webhook not configured." } });
  });
  const photos = card(page, gallery.title);
  await photos.getByRole("button", { name: "Request changes" }).click();
  const note = photos.getByRole("textbox", { name: /What should change/ });
  await expect(note).toBeFocused();
  await expect(note).toHaveAttribute("maxlength", "500");
  await note.fill("Keep the arrows on the right.");
  await photos.getByRole("button", { name: "Send request" }).click();
  const status = photos.getByRole("status");
  await expect(status).toContainText("Changes requested");
  await expect(status).toContainText("Recorded locally; decision webhook not configured.");
  await expect(status).toContainText("“Keep the arrows on the right.”");
  await expect(photos.getByRole("alert")).toHaveCount(0);
  expect(posts).toEqual([{ action: "request_changes", note: "Keep the arrows on the right." }]);
});

test("a failed delivery keeps the card waiting with a retry; answered cards render after reload", async ({ page }) => {
  await open(page, { decisions: feed([visual, { ...plain, answer: { action: "drop", note: null, delivery: "delivered",
    recorded_at: "2026-12-07T12:00:00Z", message: "Sent. The agent has your answer." } }]) });
  const answered = card(page, plain.title);
  await expect(answered).toHaveAttribute("data-answered", "true");
  await expect(answered.getByRole("status")).toContainText("Dropped");
  await expect(answered.getByRole("button", { name: "Move forward" })).toHaveCount(0);
  await page.route("**/api/decisions/todo-184/action", route => route.fulfill({ status: 502, json: {
    decision_id: "todo-184", action: "drop", note: null, delivery: "failed", recorded_at: "2026-12-07T13:41:00Z",
    message: "Recorded locally, but the decision webhook didn't answer. Try again." } }));
  const pair = card(page, visual.title);
  await pair.getByRole("button", { name: "Drop" }).click();
  await expect(pair.getByRole("status")).toContainText("Try again.");
  await expect(pair.getByRole("button", { name: "Drop" })).toBeEnabled();
  await expect(page.getByRole("navigation").getByRole("link", { name: /Decisions/ })).toContainText("1");
  await page.route("**/api/decisions/todo-184/action", route => route.fulfill({ status: 500, body: "oops" }));
  await pair.getByRole("button", { name: "Move forward" }).click();
  await expect(pair.getByRole("alert")).toHaveText("Couldn’t record that. Try again.");
});

for (const [name, decisions, text] of [
  ["unconfigured", { status: "unconfigured", feed: null, items: [], truncated: false, webhook_configured: false }, "Decisions feed not configured."],
  ["empty", feed([]), "Nothing waiting on you."],
  ["missing", feed([], { feed: "missing" }), "Today’s decision list didn’t arrive."],
] as const) {
  test(`decisions ${name} keeps Today calm`, async ({ page }) => {
    await open(page, { decisions });
    await expect(decisionsRegion(page).getByRole("status")).toHaveText(text);
    await expect(page.getByRole("navigation").getByRole("link", { name: "Decisions" })).toHaveText("Decisions");
  });
}

test("the Decisions page lists every decision", async ({ page }) => {
  await open(page);
  await page.getByRole("navigation").getByRole("link", { name: /Decisions/ }).click();
  await expect(page).toHaveURL(/\/decisions$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Decisions");
  await expect(page.getByRole("article")).toHaveCount(3);
});

test("task keyboard scope and search focus on Today", async ({ page }) => {
  await open(page);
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

test("one click clears the pressed Today toggle on a carried task", async ({ page }) => {
  await open(page);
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

test("quick add and the header Add task button schedule for Today", async ({ page }) => {
  await open(page);
  await page.keyboard.press("c");
  const input = page.getByRole("textbox", { name: "New task" });
  await expect(input).toBeFocused();
  await input.fill("Order binding samples");
  const posted = page.waitForRequest(req => new URL(req.url()).pathname === "/api/tasks" && req.method() === "POST");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  expect((await posted).postDataJSON()).toEqual({ title: "Order binding samples", today: true });
  await page.getByRole("banner").getByRole("button", { name: "Add task" }).click();
  await expect(input).toBeFocused();
});

test("Morning links redirect to Today and select its navigation item", async ({ page }) => {
  await open(page, { path: "morning?status=todo" });
  await expect(page).toHaveURL(/\/today\?status=todo$/);
  const nav = page.getByRole("navigation");
  await expect(nav.getByRole("link", { name: "Morning" })).toHaveCount(0);
  await expect(nav.getByRole("link", { name: "Today" })).toHaveAttribute("aria-current", "page");
});
