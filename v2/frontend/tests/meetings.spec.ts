import { expect, test, type Locator, type Page } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";
import type { Meeting } from "../src/lib/meetings";
import { normalAlarm } from "./alarm-fixture";

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({ server: { port: 0 }, logLevel: "error" });
  await server.listen();
});
test.afterAll(async () => { await server?.close(); });
test.use({ timezoneId: "Pacific/Kiritimati" });

const day = "2040-01-12";
const now = day + "T14:30:00Z"; // 9:30 AM in Detroit.
function event(id: number, title: string, start_at: string, end_at: string, all_day = false): Meeting {
  return { id, title, start_at, end_at, all_day };
}
const allDay = event(1, "Paper fair", day, "2040-01-13", true);
const sprint = event(2, "Sprint planning", day + "T14:00Z", day + "T15:30Z");
const review = event(3, "Design review", day + "T15:00Z", day + "T16:00Z");
const done = event(4, "Paper workshop", day + "T12:00Z", now);

async function open(page: Page, rows: Meeting[], options: {
  clock?: string; day?: string; tz?: string; failure?: boolean; pending?: Promise<void>;
} = {}) {
  const requests: URL[] = [];
  await page.clock.setFixedTime(new Date(options.clock ?? now));
  await page.route("**/api/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/meetings") {
      requests.push(url);
      await options.pending;
      return route.fulfill({ json: options.failure ? { detail: "fixture error" } : rows, status: options.failure ? 503 : 200 });
    }
    const json = url.pathname === "/api/bar" ? { tz: options.tz ?? "America/Detroit", day: options.day ?? day }
      : url.pathname === "/api/alarm" ? { status: "ok", states: normalAlarm, next_day: "tomorrow" }
      : url.pathname === "/api/briefing/morning" ? { status: "unconfigured" }
      : url.pathname === "/api/agent-work" ? { waiting_on_dev: [] } : [];
    return route.fulfill({ json });
  });
  await page.route("**/health", route => route.fulfill({ json: { version: "test", schema_version: 10 } }));
  await page.goto(new URL("today", server.resolvedUrls!.local[0]).href);
  const card = page.getByRole("region", { name: "Meetings", exact: true });
  return { card, header: card.getByRole("button"), requests };
}

const cases: [string, Meeting[], string][] = [
  ["in progress", [sprint], "Now · Sprint planning until 10:30 AM"],
  ["overlap chooses earliest start then lowest ID", [sprint, { ...sprint, id: 7, title: "Book club" },
    event(8, "Paper workshop", day + "T14:15Z", day + "T14:45Z")], "Now · Sprint planning until 10:30 AM"],
  ["next today", [done, review], "10:00 AM · Design review"],
  ["tomorrow", [done, event(5, "Team lunch", "2040-01-13T14:00Z", "2040-01-13T15:00Z")], "Tomorrow 9:00 AM · Team lunch"],
  ["later weekday", [event(5, "Paper workshop", "2040-01-16T14:00Z", "2040-01-16T15:00Z")], "Mon 9:00 AM · Paper workshop"],
  ["none upcoming", [done], "No upcoming meetings"],
  ["only all-day", [allDay], "No upcoming meetings"],
  ["all-day before timed", [allDay, review], "10:00 AM · Design review"],
];
for (const [name, meetings, label] of cases) {
  test("collapsed line · " + name, async ({ page }) => {
    const { header } = await open(page, meetings);
    await expect(header).toHaveAccessibleName("Meetings " + label);
    await expect(page.locator("body")).not.toContainText(/\d{4}-\d\d-\d\d|\d+:\d\d:\d\d/);
  });
}

test("loading and unavailable stay calm and toggleable", async ({ page }) => {
  let finish!: () => void;
  const { header, card } = await open(page, [], { failure: true, pending: new Promise(resolve => { finish = resolve; }) });
  await expect(header).toHaveAccessibleName("Meetings Loading meetings…");
  await header.click();
  await expect(card.getByRole("status")).toHaveText("Loading meetings…");
  finish();
  await expect(card.getByRole("status")).toHaveText("Meetings unavailable");
  await header.click();
  await expect(header).toHaveAccessibleName("Meetings Meetings unavailable");
  await expect(page.locator("body")).not.toContainText("fixture error");
});

test("click, Enter and Space toggle without storage; reload collapses and shortcuts work", async ({ page }) => {
  const { header } = await open(page, []);
  await expect(header).toHaveAttribute("aria-expanded", "false");
  const details = page.locator("#" + await header.getAttribute("aria-controls"));
  await expect(details).toHaveCount(1);
  await expect(details).toBeHidden();
  const storage = () => page.evaluate(() => [JSON.stringify(localStorage), JSON.stringify(sessionStorage), location.href]);
  const before = await storage();
  await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "true");
  await expect(details).toBeVisible();
  await header.press("Enter");
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await header.press("Tab");
  await expect(page.getByLabel("New task")).toBeFocused();
  await header.press("Space");
  await expect(header).toHaveAttribute("aria-expanded", "true");
  expect(await storage()).toEqual(before);
  await header.press("c");
  await expect(page.getByLabel("New task")).toBeFocused();
  await page.reload();
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await expect(details).toBeHidden();
});

const box = async (locator: Locator) => (await locator.boundingBox())!;
test("timeline packs overlaps to scale, marks now and lists all-day dates", async ({ page }) => {
  const { card, header } = await open(page, [
    event(10, "Previous fair", "2040-01-10", day, true),
    event(11, "Workshop week", "2040-01-11", "2040-01-15", true), allDay, sprint, review,
    event(12, "Team lunch", day + "T16:00Z", day + "T17:00Z"),
    event(13, "Later fair", "2040-01-13", "2040-01-14", true),
  ]);
  await header.click();
  await expect(card.getByRole("group", { name: "All-day meetings" }).getByRole("listitem")).toHaveText(["Workshop week", "Paper fair"]);
  const grid = card.getByRole("group", { name: "Today's timeline" });
  const area = await box(grid);
  const step = area.height / 12;
  await expect(grid.getByText("7 AM", { exact: true })).toBeVisible();
  await expect(grid.getByText("7 PM", { exact: true })).toBeVisible();
  const a = await box(grid.getByTitle("Sprint planning · 9:00 AM – 10:30 AM"));
  const b = await box(grid.getByTitle("Design review · 10:00 AM – 11:00 AM"));
  const c = await box(grid.getByTitle("Team lunch · 11:00 AM – 12:00 PM"));
  expect(b.x - a.x).toBeCloseTo(area.width / 2, 0);
  expect(a.width).toBeCloseTo(b.width, 0);
  expect(c.width).toBeGreaterThan(a.width * 1.9);
  expect(a.y - area.y).toBeCloseTo(2 * step);
  expect(b.y - area.y).toBeCloseTo(3 * step);
  expect(a.height - b.height).toBeCloseTo(step / 2);
  const line = await box(grid.getByRole("img", { name: "Current time" }));
  expect(line.y - area.y).toBeCloseTo(2.5 * step);
  await expect(page.locator("body")).not.toContainText(/\d{4}-\d\d-\d\d|\d+:\d\d:\d\d/);
});

test("timeline stretches to whole hours and hides now outside its range", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { card, header } = await open(page, [
    event(1, "Early review", day + "T10:45Z", day + "T12:00Z"),
    event(2, "Late review", "2040-01-13T01:00Z", "2040-01-13T02:20Z"),
  ], { clock: day + "T09:15Z" });
  await header.click();
  await expect(card.getByText("5 AM", { exact: true })).toBeVisible();
  await expect(card.getByText("10 PM", { exact: true })).toBeVisible();
  await expect(card.getByRole("img", { name: "Current time" })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("pre-dawn uses the server day, clips both 4 AM boundaries and queries eight days with Z", async ({ page }) => {
  const { card, header, requests } = await open(page, [
    event(1, "Early workshop", "2040-03-10T06:00Z", "2040-03-10T10:00Z"),
    event(2, "Late workshop", "2040-03-11T07:00Z", "2040-03-11T09:15Z"),
    event(3, "Morning review", "2040-03-11T08:00Z", "2040-03-11T09:00Z"),
  ], { day: "2040-03-10", clock: "2040-03-11T07:30Z" }); // 3:30 AM after spring forward.
  await expect(header).toHaveAccessibleName("Meetings Now · Late workshop until 5:15 AM");
  const query = requests[0];
  expect(query.search).not.toMatch(/\+|%2b/i);
  expect(Object.fromEntries(query.searchParams)).toEqual({
    start: "2040-03-10T09:00:00.000Z", end: "2040-03-18T08:00:00.000Z",
  });
  await header.click();
  await expect(card.getByTitle("Early workshop · 4:00 AM – 5:00 AM")).toBeVisible();
  await expect(card.getByTitle("Late workshop · 3:00 AM – 4:00 AM")).toBeVisible();
  await expect(card.getByText("Morning review")).toHaveCount(0);
  const grid = card.getByRole("group", { name: "Today's timeline" });
  const area = await box(grid);
  const line = await box(grid.getByRole("img", { name: "Current time" }));
  expect(line.y - area.y).toBeCloseTo(area.height * 22.5 / 23);
});

test("UTC uses its own server day and clock labels", async ({ page }) => {
  const { header, requests } = await open(page, [event(1, "Morning review", day + "T09:00Z", day + "T10:00Z")],
    { tz: "UTC", clock: day + "T08:30Z" });
  await expect(header).toHaveAccessibleName("Meetings 9:00 AM · Morning review");
  expect(requests[0].searchParams.get("start")).toBe(day + "T04:00:00.000Z");
});


test("at 3:30 AM a pre-reset start is today and a 4 AM start is tomorrow", async ({ page }) => {
  const { header, requests } = await open(page, [
    event(1, "Paper workshop", day + "T08:45Z", day + "T09:00Z"),
    event(2, "Design review", day + "T09:00Z", day + "T10:00Z"),
  ], { day: "2040-01-11", clock: day + "T08:30Z" });
  await expect(header).toHaveAccessibleName("Meetings 3:45 AM · Paper workshop");
  expect(requests[0].searchParams.get("start")).toBe("2040-01-11T09:00:00.000Z");
  await page.route("**/api/meetings?*", route => route.fulfill({ json: [
    event(2, "Design review", day + "T09:00Z", day + "T10:00Z"),
  ] }));
  await page.reload();
  await expect(header).toHaveAccessibleName("Meetings Tomorrow 4:00 AM · Design review");
});
