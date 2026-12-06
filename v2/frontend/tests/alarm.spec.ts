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
      path === "/api/briefing/morning" ? { status: "unconfigured" } :
      path === "/api/agent-work" ? { waiting_on_dev: [] } : [];
    await route.fulfill({ json, status: path === "/api/alarm" && status === "unavailable" ? 503 : 200 });
  });
  await page.route("**/health", route => route.fulfill({ json: { version: "test", schema_version: 6 } }));
  await page.goto(new URL("today", server.resolvedUrls!.local[0]).href);
  return page.getByRole("region", { name: "Alarm", exact: true });
}

test.use({ timezoneId: "Pacific/Kiritimati" }); // The normal HA instant is already Wednesday here.

for (const [name, day, next, source, label] of [
  ["tomorrow", "tomorrow", normal.next, "weekday", "Tomorrow 6:45 AM"],
  ["tomorrow override", "tomorrow", "2026-12-08T05:15:00-05:00", "override", "Tomorrow 5:15 AM · one-time"],
  ["today before dawn", "today", normal.next, "weekday", "Today 6:45 AM"],
  ["today override", "today", normal.next, "override", "Today 6:45 AM · one-time"],
  ["after tomorrow", "other", "2026-12-14T06:45:00-05:00", "weekday", "No alarm tomorrow · next Mon 6:45 AM"],
]) {
  test(`collapsed summary: ${name}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const card = await open(page, { ...normal, next, source }, "ok", day);
    await expect(card.getByRole("button", { expanded: false })).toHaveAccessibleName(`Alarm ${label}`);
    await expect(page.locator("body")).not.toContainText(/2026-12-\d\dT|T06:45|-05:00/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
}

test("click, Enter and Space toggle the controls; reload starts collapsed", async ({ page }) => {
  const card = await open(page);
  const toggle = card.getByRole("button", { name: /^Alarm/ });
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
  await toggle.press("Tab");
  await expect(page.getByLabel("New task")).toBeFocused();
  await toggle.press("Space");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(await storage()).toEqual(before);
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(details).toBeHidden();
});

test("scheduled time keeps HA’s weekday and wall time", async ({ page }) => {
  const card = await open(page);
  await card.getByRole("button", { expanded: false }).click();
  await expect(card.getByText("Tue 6:45 AM", { exact: true })).toHaveAttribute("datetime", normal.next);
  await expect(card.getByText("6:45 AM", { exact: true })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(/2026-12-08T|T06:45|-05:00/);
});

test("no alarm scheduled keeps controls enabled", async ({ page }) => {
  const card = await open(page, { ...normal, next: "unknown", next_time: "unknown", source: "unknown", next_enabled: "off" }, "ok", null);
  await expect(card.getByRole("button", { expanded: false })).toHaveAccessibleName("Alarm No alarm scheduled");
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
  await expect(card.getByRole("button", { expanded: false })).toHaveAccessibleName("Alarm Tomorrow 11:58 AM · one-time");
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
  await expect(failed).toHaveAccessibleName("Alarm Couldn’t confirm the change with Home Assistant.");
  await failed.click();
  await card.getByRole("button", { name: "Retry" }).click();
  await expect(skip).toBeEnabled();
});

test("unreachable disables alarm controls", async ({ page }) => {
  const card = await open(page, normal, "unavailable");
  const toggle = card.getByRole("button", { expanded: false });
  await expect(toggle).toHaveAccessibleName("Alarm Home Assistant unavailable.");
  await toggle.click();
  await expect(card.getByRole("button", { name: "Retry" })).toBeEnabled();
  await expect(card.getByText("Home Assistant unavailable.")).toBeVisible();
  for (const control of await card.locator("fieldset input, fieldset button").all()) await expect(control).toBeDisabled();
});

test("unconfigured leaves Today usable", async ({ page }) => {
  const card = await open(page, normal, "unconfigured");
  await expect(card.getByRole("button", { expanded: false })).toHaveAccessibleName("Alarm Alarm not configured.");
  await expect(page.getByLabel("New task")).toBeEnabled();
});
