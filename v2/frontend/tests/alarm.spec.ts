import { expect, test, type Page } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";

import { normalAlarm as normal } from "./alarm-fixture";

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({ server: { port: 0 }, logLevel: "error" });
  await server.listen();
});
test.afterAll(async () => { await server?.close(); });

async function open(page: Page, states = normal, status = "ok", nextDay: string | null = "tomorrow") {
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    const json = path === "/api/alarm" ? { states, status, next_day: nextDay } :
      path === "/api/bar" ? { tz: "America/Detroit", day: "2026-12-07" } :
      path === "/api/briefing/morning" ? { status: "unconfigured" } :
      path === "/api/agent-work" ? { waiting_on_dev: [] } : [];
    await route.fulfill({ json, status: path === "/api/alarm" && status === "unavailable" ? 503 : 200 });
  });
  await page.route("**/health", route => route.fulfill({ json: { version: "test", schema_version: 6 } }));
  await page.goto(new URL("today", server.resolvedUrls!.local[0]).href);
  return page.getByRole("region", { name: "Next alarm", exact: true });
}

test.use({ timezoneId: "Pacific/Kiritimati" }); // The normal HA instant is already Wednesday here.

for (const [name, day, next, next_time, source, label] of [
  ["tomorrow", "tomorrow", normal.next, normal.next_time, "weekday", "6:45 AM Tomorrow · Weekdays"],
  ["tomorrow override", "tomorrow", "2026-12-08T05:15:00-05:00", "05:15", "override", "5:15 AM Tomorrow · One-time"],
  ["today before dawn", "today", normal.next, normal.next_time, "weekday", "6:45 AM Today · Weekdays"],
  ["today override", "today", normal.next, normal.next_time, "override", "6:45 AM Today · One-time"],
  ["after tomorrow", "other", "2026-12-15T04:00:00Z", "23:00", "weekday", "11:00 PM No alarm tomorrow · next Mon · Weekdays"],
]) {
  test(`collapsed summary: ${name}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const card = await open(page, { ...normal, next, next_time, source }, "ok", day);
    await expect(card.getByRole("button", { expanded: false })).toHaveAccessibleName(`Next alarm ${label}`);
    await expect(page.locator("body")).not.toContainText(/2026-12-\d\dT|T06:45|-05:00/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
}

test("after-tomorrow override keeps one-time and Awake within the phone card", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const card = await open(page, { ...normal, next: "2026-12-14T10:15:00-05:00", next_time: "10:15", source: "override", awake_today: "on" }, "ok", "other");
  const header = card.getByRole("button", { expanded: false });
  await expect(header).toHaveAccessibleName("Next alarm Awake 10:15 AM No alarm tomorrow · next Mon · One-time");
  await expect(header.getByText("Awake", { exact: true })).toBeVisible();
  expect(await header.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("Awake switch follows read-back on click and keyboard", async ({ page }) => {
  const card = await open(page);
  const header = card.getByRole("button", { name: /^Next alarm/ });
  const marker = header.getByText("Awake", { exact: true });
  await expect(marker).toHaveCount(0);
  await header.click();
  const toggle = card.getByRole("switch", { name: "Awake for the day" });
  const hint = "Turning this off before noon re-arms today's alarms.";
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toHaveAccessibleDescription(hint);
  await expect(card.getByText(hint, { exact: true })).toBeVisible();
  const writes: boolean[] = [];
  await page.route("**/api/alarm/awake-today", async route => {
    expect(route.request().method()).toBe("POST");
    writes.push(route.request().postDataJSON().enabled);
    // HA confirms the second attempt to turn on, then confirms turning off.
    await route.fulfill({ json: { status: "ok", next_day: "tomorrow",
      states: { ...normal, awake_today: writes.length === 2 ? "on" : "off" } } });
  });
  await toggle.click();
  await expect.poll(() => writes.length).toBe(1);
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  await toggle.press("Space");
  await expect(toggle).toBeChecked();
  await header.click();
  await expect(marker).toBeVisible();
  await header.click();
  await toggle.press("Enter");
  await expect(toggle).not.toBeChecked();
  expect(writes).toEqual([true, true, false]);
  await header.click();
  await expect(marker).toHaveCount(0);
});

test("failed Awake write keeps the last read-back until retry", async ({ page }) => {
  const states = { ...normal, awake_today: "on" };
  const card = await open(page, states);
  await card.getByRole("button", { expanded: false }).click();
  const toggle = card.getByRole("switch", { name: "Awake for the day" });
  await page.route("**/api/alarm/awake-today", route => route.fulfill({ status: 502, json: { status: "write_failed" } }));
  await toggle.click();
  await expect(card.getByRole("status")).toContainText("Couldn’t confirm");
  await expect(toggle).toBeDisabled();
  await expect(toggle).toBeChecked();
  states.awake_today = "off";
  await card.getByRole("button", { name: "Retry" }).click();
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
});

test("click, Enter and Space toggle the controls; reload starts collapsed", async ({ page }) => {
  const card = await open(page);
  const toggle = card.getByRole("button", { name: /^Next alarm/ });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  const details = page.locator("#" + await toggle.getAttribute("aria-controls"));
  await expect(details).toHaveCount(1);
  await expect(details).toBeHidden();
  const storage = () => page.evaluate(() => [JSON.stringify(localStorage), JSON.stringify(sessionStorage), location.href]);
  const before = await storage();
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(details).toBeVisible();
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  // The tile's schedule switch, then Tasks: the first section after the glance strip.
  await toggle.press("Tab");
  await expect(card.getByRole("switch", { name: "Weekday alarm" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("New task")).toBeFocused();
  await toggle.press("Space");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(await storage()).toEqual(before);
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(details).toBeHidden();
});

test("UTC weekday alarm shows 7:00 AM in the summary and scheduled line", async ({ page }) => {
  const card = await open(page, { ...normal, next: "2026-12-07T12:00:00+00:00", next_time: "07:00" });
  const header = card.getByRole("button", { expanded: false });
  await expect(header).toHaveAccessibleName("Next alarm 7:00 AM Tomorrow · Weekdays");
  await header.click();
  await expect(card.getByText("7:00 AM", { exact: true })).toBeVisible();
  await expect(card.getByText("Scheduled Mon 7:00 AM", { exact: true })).toBeVisible();
});

test("scheduled time keeps the app weekday in a different browser timezone", async ({ page }) => {
  const card = await open(page);
  await card.getByRole("button", { expanded: false }).click();
  await expect(card.getByText("Tue 6:45 AM", { exact: true })).toHaveAttribute("datetime", normal.next);
  await expect(card.getByText("6:45 AM", { exact: true })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(/2026-12-08T|T06:45|-05:00/);
});

test("no alarm scheduled keeps controls enabled", async ({ page }) => {
  const card = await open(page, { ...normal, next: "unknown", next_time: "unknown", source: "unknown", next_enabled: "off" }, "ok", null);
  await expect(card.getByRole("button", { expanded: false })).toHaveAccessibleName("Next alarm Off Nothing scheduled");
  await card.getByRole("button", { expanded: false }).click();
  await expect(card.getByText("No alarm scheduled", { exact: true })).toBeVisible();
  await expect(card).not.toContainText(/unknown|disabled/);
  await expect(card.getByLabel("Tomorrow’s override")).toBeEnabled();
  await expect(card.getByLabel("Weekend enabled")).toBeEnabled();
  await expect(card.getByRole("button", { name: "Skip today" })).toBeEnabled();
});

test("normal on a phone, keyboard shortcuts and override window", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const card = await open(page);
  await card.getByRole("button", { expanded: false }).click();
  await expect(card.getByText("6:45 AM", { exact: true })).toBeVisible();
  await expect(card.getByText("weekday · enabled")).toBeVisible();
  await expect(card.getByLabel("Weekday enabled")).toBeChecked();
  await expect(card.getByLabel("Weekend enabled")).not.toBeChecked();
  await expect(card.getByLabel("Weekend time", { exact: true })).toHaveValue("08:30");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.keyboard.press("c");
  await expect(page.getByLabel("New task")).toBeFocused();
  let posts = 0;
  await page.route("**/api/alarm/override", async route => {
    posts++;
    expect(route.request().postDataJSON().time).toBe("11:59:00");
    await route.fulfill({ json: { status: "ok", next_day: "tomorrow", states: { ...normal, source: "override", next: "2026-12-08T11:58:00-05:00",
      next_time: "11:58", override: "2026-12-08 11:58:00" } } });
  });
  const input = card.getByLabel("Tomorrow’s override");
  for (const invalid of ["03:00", "13:00", "12:00", "12:00:01"]) {
    await input.fill(invalid);
    await card.getByRole("button", { name: "Set", exact: true }).click();
    expect(await input.evaluate(el => (el as HTMLInputElement).validity.valid)).toBe(false);
  }
  expect(posts).toBe(0);
  await input.fill("11:59");
  await card.getByRole("button", { name: "Set", exact: true }).click();
  await expect(input).toHaveValue("11:58");
  await expect(card.getByText("Set for Tue 11:58 AM")).toBeVisible();
  await expect(card.getByRole("button", { name: "Clear" })).toBeEnabled();
  expect(posts).toBe(1);
  await card.getByRole("button", { expanded: true }).click();
  await expect(card.getByRole("button", { expanded: false })).toHaveAccessibleName("Next alarm 11:58 AM Tomorrow · One-time");
});

test("skip and failed write show the confirmed state only", async ({ page }) => {
  const card = await open(page);
  await card.getByRole("button", { expanded: false }).click();
  await page.route("**/api/alarm/skip-today", route => route.fulfill({ json: {
    status: "ok", next_day: "tomorrow", states: { ...normal, done_today: "on" },
  } }));
  const skip = card.getByRole("button", { name: "Skip today" });
  await skip.click();
  await expect(card.getByText("Done for today")).toBeVisible();
  await expect(skip).toBeDisabled();
  await page.route("**/api/alarm/weekend/enabled", route => route.fulfill({ status: 502, json: { status: "write_failed" } }));
  await card.getByLabel("Weekend enabled").click();
  await expect(card.getByRole("status")).toContainText("Couldn’t confirm");
  await expect(card.getByLabel("Weekday time", { exact: true })).toHaveValue("");
  await expect(card.getByText("6:45 AM", { exact: true })).toHaveCount(0);
  await expect(card.getByLabel("Weekend enabled")).toBeDisabled();
  await card.getByRole("button", { expanded: true }).click();
  const failed = card.getByRole("button", { expanded: false });
  await expect(failed).toHaveAccessibleName("Next alarm — Not confirmed");
  await failed.click();
  await card.getByRole("button", { name: "Retry" }).click();
  await expect(skip).toBeEnabled();
});

test("unreachable disables alarm controls", async ({ page }) => {
  const card = await open(page, normal, "unavailable");
  const toggle = card.getByRole("button", { expanded: false });
  await expect(toggle).toHaveAccessibleName("Next alarm — Unavailable");
  await toggle.click();
  await expect(card.getByRole("button", { name: "Retry" })).toBeEnabled();
  await expect(card.getByText("Home Assistant unavailable.")).toBeVisible();
  await expect(card.getByRole("switch", { name: "Awake for the day" })).toBeDisabled();
  for (const control of await card.locator("fieldset input, fieldset button").all()) await expect(control).toBeDisabled();
});

test("unconfigured leaves Today usable", async ({ page }) => {
  const card = await open(page, normal, "unconfigured");
  const header = card.getByRole("button", { expanded: false });
  await expect(header).toHaveAccessibleName("Next alarm — Not set up");
  await header.click();
  await expect(card.getByRole("switch", { name: "Awake for the day" })).toBeDisabled();
  await expect(page.getByLabel("New task")).toBeEnabled();
});

test("the tile switch turns the next alarm's schedule off and on, and clears a one-time alarm", async ({ page }) => {
  const card = await open(page);
  const toggle = card.getByRole("switch", { name: "Weekday alarm" });
  await expect(toggle).toBeChecked();
  const writes: [string, unknown][] = [];
  await page.route("**/api/alarm/weekday/enabled", async route => {
    const body = route.request().postDataJSON();
    writes.push(["weekday", body]);
    await route.fulfill({ json: { status: "ok", next_day: "tomorrow", states: { ...normal, weekday_enabled: body.enabled ? "on" : "off" } } });
  });
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await toggle.press("Space");
  await expect(toggle).toBeChecked();
  expect(writes).toEqual([["weekday", { enabled: false }], ["weekday", { enabled: true }]]);
});

test("a one-time alarm's switch clears the override", async ({ page }) => {
  const card = await open(page, { ...normal, source: "override", override: "2026-12-08 05:15:00", next_time: "05:15" });
  const toggle = card.getByRole("switch", { name: "One-time alarm" });
  await expect(toggle).toBeChecked();
  const cleared = page.waitForRequest(req => req.url().endsWith("/api/alarm/override/clear") && req.method() === "POST");
  await page.route("**/api/alarm/override/clear", route => route.fulfill({ json: { status: "ok", next_day: "tomorrow", states: normal } }));
  await toggle.click();
  expect((await cleared).postDataJSON()).toEqual({});
  await expect(card.getByRole("switch", { name: "Weekday alarm" })).toBeChecked();
});
