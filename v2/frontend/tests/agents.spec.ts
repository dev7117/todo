import { expect, test, type Page } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({ server: { port: 0 }, logLevel: "error" });
  await server.listen();
});
test.afterAll(async () => { await server?.close(); });

async function openAgents(page: Page, configured = true) {
  const stamp = new Date(Date.now() - 3 * 86400_000).toISOString();
  const bots = ["atlas-finch", "my-bot", "quill"].map((agent, index) => ({
    agent, last_touched_at: stamp, tasks: index === 0 ? [
      { id: 7, title: "Fold the lanterns", status: "in_progress", model: "paper", project_id: null, parent_title: null },
      { id: 8, title: "Choose the ribbon", status: "waiting", model: null, project_id: 1, parent_title: "Prepare the decorations" },
    ] : [],
  }));
  const repo = "example-org/garden-notes";
  const issue = (number: number, title: string) => ({
    number, title, repo, kind: "issue", state: "issue open", url: `https://github.com/${repo}/issues/${number}`,
    updated_at: stamp, author: "fern", ci: "absent", waiting_on_dev: false, prs: [],
  });
  const pr = { ...issue(4, "Add the lantern guide"), kind: "pr", state: "in review", bots: ["atlas-finch", "my-bot"],
    url: `https://github.com/${repo}/pull/4` };
  const flagged = { ...issue(2, "Pick a paper weight"), waiting_on_dev: true };
  const items = [issue(1, "Plan the autumn series"), flagged, { ...issue(3, "Print lantern guides"), prs: [pr] },
    { ...issue(5, "Bind lantern guides"), prs: [pr] }];
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    const json = path === "/api/agents" ? bots : path === "/api/agent-work" ? {
      configured, last_updated_at: configured ? stamp : null, last_error: null,
      waiting_on_dev: configured ? [flagged] : [], repos: configured ? [{ repo, items }] : [], recent: [],
    } : [];
    return route.fulfill({ json });
  });
  await page.route("**/health", route => route.fulfill({ json: { version: "test", schema_version: 9 } }));
  await page.goto(new URL("/agents", server.resolvedUrls!.local[0]).href);
}

test("bot cards show shared initials, current work, and idle time", async ({ page }) => {
  await openAgents(page);
  const card = page.getByRole("article", { name: "atlas-finch" });
  const avatar = card.getByText("AF", { exact: true });
  await expect(avatar).toBeVisible();
  const color = await avatar.evaluate(el => getComputedStyle(el).backgroundColor);
  expect(color).not.toBe("rgba(0, 0, 0, 0)");
  await expect(card.getByRole("link", { name: "Fold the lanterns" })).toHaveAttribute("href", "/tasks/7");
  await expect(card).toContainText("In progress · paper");
  await expect(card.getByRole("listitem").filter({ hasText: "Choose the ribbon" })).toContainText("Subtask of Prepare the decorations");
  await expect(card).toContainText("Waiting");
  await expect(card.getByRole("link", { name: "Add the lantern guide" })).toHaveCount(1);
  const coauthor = page.getByRole("article", { name: "my-bot" });
  await expect(coauthor.getByText("MB", { exact: true })).toBeVisible();
  await expect(coauthor).toContainText("1 open PR");
  const idle = page.getByRole("article", { name: "quill" });
  await expect(idle.getByText("Q", { exact: true })).toBeVisible();
  await expect(idle).toContainText("Idle · Last touched 3d ago");
  const nav = page.getByRole("navigation");
  await nav.getByRole("link", { name: "Tasks" }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await nav.getByRole("link", { name: /Agents/ }).click();
  await expect(avatar).toHaveCSS("background-color", color);
});

test("only unlinked, unflagged issues collapse under Backlog", async ({ page }) => {
  await openAgents(page);
  const repo = page.getByRole("region", { name: "example-org/garden-notes" });
  await expect(repo.getByRole("link").first()).toContainText("Print lantern guides");
  await expect(repo).toContainText("Pick a paper weight");
  await expect(repo).not.toContainText("Plan the autumn series");
  const waiting = page.getByRole("region", { name: /Waiting on you/ });
  await expect(waiting).toContainText("Pick a paper weight");
  const regions = page.getByRole("main").getByRole("region");
  await expect(regions.nth(0)).toHaveAccessibleName(/Waiting on you/);
  await expect(regions.nth(1)).toHaveAccessibleName("Bots");
  await expect(regions.nth(2)).toHaveAccessibleName("example-org/garden-notes");
  const backlog = page.locator("details").filter({ has: page.locator("summary", { hasText: "Backlog" }) });
  const summary = backlog.locator("summary");
  await expect(summary).toHaveText("Backlog (1)");
  await expect(backlog.getByText("Plan the autumn series")).toBeHidden();
  await summary.click();
  await expect(backlog.getByText("Plan the autumn series")).toBeVisible();
  await expect(backlog.getByRole("link")).toHaveCount(1);
});

for (const configured of [true, false]) {
  test(`phone cards fit with GitHub ${configured ? "connected" : "unconfigured"}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openAgents(page, configured);
    await expect(page.getByRole("article")).toHaveCount(3);
    if (configured) await expect(page.getByText("Backlog (1)")).toBeVisible();
    else await expect(page.getByRole("heading", { name: "GitHub not configured" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
}
