import { expect, test, type Page } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";
import { readFileSync } from "node:fs";

const fixture = JSON.parse(readFileSync(new URL("../../tests/fixtures/morning.json", import.meta.url), "utf8"));

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({ server: { port: 0 }, logLevel: "error" });
  await server.listen();
});
test.afterAll(async () => { await server?.close(); });

type Response = { payload: unknown; status: string; age?: number };
async function open(page: Page, response: Response) {
  // The UTC date has rolled over, but it is still December 5 in Detroit.
  await page.clock.setFixedTime(new Date("2026-12-06T02:00:00Z"));
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    const tasks = ["Pack supplies", "Check proofs", "Later"].map((title, i) =>
      ({ id: i + 1, title, status: "todo", notes: "", is_today: i < 2, project_id: null, parent_id: null }));
    const json = path === "/api/briefing/morning" ? response : path === "/api/tasks" ? tasks
      : path === "/api/agent-work" ? { waiting_on_dev: [] } : [];
    return route.fulfill({ json });
  });
  await page.route("**/health", route => route.fulfill({ json: { version: "test", schema_version: 6 } }));
  await page.goto(new URL("morning", server.resolvedUrls!.local[0]).href);
  await expect(page.getByRole("button", { name: "Edit Pack supplies" })).toBeVisible();
}

test("decisions, task keyboard scope, alerts and topic stories", async ({ page }) => {
  await open(page, { status: "ok", payload: fixture });
  await expect(page.locator("main h2")).toHaveText(["Waiting on your yes", "Today", "Briefing"]);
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
  const story = page.getByText(fixture.topics[0].stories[0].title, { exact: true });
  await expect(story).toBeVisible();
  await page.route("**/api/briefing/morning", route => route.fulfill({ status: 503 }), { times: 1 });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const notice = page.getByText("Couldn’t refresh Briefing. Showing the previous snapshot.");
  await expect(notice).toBeVisible();
  await expect(story).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(notice).toHaveCount(0);
});

test("quick add schedules the new task for Today", async ({ page }) => {
  await open(page, { status: "ok", payload: fixture });
  await page.keyboard.press("c");
  await page.getByRole("textbox", { name: "Task title" }).fill("Order binding samples");
  const posted = page.waitForRequest(req => new URL(req.url()).pathname === "/api/tasks" && req.method() === "POST");
  await page.getByRole("button", { name: "Add task" }).click();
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
    else await expect(page.getByText("Waiting on your yes")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Alerts" })).toHaveCount(0);
    await expect(page.getByText(payload.topics[0].stories[0].title)).toBeVisible();
  });
}

test("no edition yet", async ({ page }) => {
  await open(page, { status: "ok", payload: { ...fixture, edition: null,
    sources: { expected: [], received: [], missing: [], invalid: [] },
    decisions: { feed: "not_expected", items: [], truncated: false }, topics: [], alerts: [] } });
  await expect(page.getByText("No briefing yet.")).toBeVisible();
  await expect(page.getByText(/Stale edition/)).toHaveCount(0);
});
