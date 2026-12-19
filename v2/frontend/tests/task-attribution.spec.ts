import { expect, test } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({ server: { port: 0 }, logLevel: "error" });
  await server.listen();
});
test.afterAll(async () => { await server?.close(); });

test("board and editor show, validate and clear task attribution", async ({ page }) => {
  const tasks = [
    { title: "Fold the kite", agent: "atlas-finch", model: "alpha" },
    { title: "Cut the sail", agent: "atlas finch", model: null },
    { title: "Trace the keel", agent: null, model: "alpha" },
    { title: "Wind the reel", agent: null, model: null },
    { title: "Tie the tail", agent: "atlas-finch", model: "alpha" },
  ].map((row, i) => ({ ...row, id: i + 1, notes: "", parent_id: null, project_id: null,
    status: i === 4 ? "done" : "todo", completed_at: i === 4 ? new Date().toISOString() : null }));
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/tasks/4" && route.request().method() === "PATCH") {
      Object.assign(tasks[3], route.request().postDataJSON());
      await route.fulfill({ json: tasks[3] });
      return;
    }
    const json = path === "/api/tasks" ? tasks
      : path === "/api/tasks/4/history" ? [{ id: 1, field: "agent", timestamp: "2026-01-02T00:00:00Z", old_value: "quill", new_value: null }]
      : path === "/api/agent-work" ? { waiting_on_dev: [] } : [];
    await route.fulfill({ json });
  });
  await page.route("**/health", route => route.fulfill({ json: { version: "test", schema_version: 9 } }));
  await page.goto(new URL("/tasks", server.resolvedUrls!.local[0]).href);
  const card = (title: string) => page.getByRole("button", { name: new RegExp(title) });
  const both = "Worked on by atlas-finch, model alpha";
  for (const title of ["Fold the kite", "Tie the tail"]) {
    const button = card(title);
    await expect(button).toHaveAccessibleName(new RegExp(both));
    const chips = button.getByRole("img", { name: both });
    await expect(chips.getByText("AF", { exact: true })).toBeVisible();
    await expect(chips.getByText("alpha", { exact: true })).toBeVisible();
  }
  await expect(page.getByRole("region", { name: "Done", exact: true }).getByRole("img", { name: both })).toBeVisible();
  await expect(card("Cut the sail").getByRole("img", { name: "Worked on by atlas finch", exact: true })).toHaveText("AF");
  await expect(card("Trace the keel").getByRole("img", { name: "Uses alpha", exact: true })).toHaveText("alpha");
  await expect(card("Wind the reel").getByRole("img")).toHaveCount(0);
  await card("Wind the reel").click();
  await page.getByText("History", { exact: true }).click();
  await expect(page.getByRole("region", { name: "History for Wind the reel" })).toContainText("Bot: quill → Empty");
  await page.getByText("Bot attribution").click();
  const bot = page.getByRole("textbox", { name: "Bot", exact: true });
  const model = page.getByRole("textbox", { name: "Model", exact: true });
  for (const field of [bot, model]) {
    await field.fill("a".repeat(33));
    await expect(field).toHaveValue("a".repeat(32));
    for (const invalid of ["Cobalt", "cloud sail"]) {
      await field.fill(invalid);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(field).toBeFocused();
      expect(await field.evaluate(el => (el as HTMLInputElement).validity.patternMismatch)).toBe(true);
      expect(tasks[3].agent).toBeNull();
      expect(tasks[3].model).toBeNull();
    }
    await field.fill("");
  }
  for (const [agentSlug, modelSlug] of [["cobalt-kite-7", "v".repeat(32)], ["", ""]]) {
    await bot.fill(agentSlug);
    await model.fill(modelSlug);
    const patched = page.waitForRequest(r => r.method() === "PATCH" && r.url().endsWith("/api/tasks/4"));
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect((await patched).postDataJSON()).toMatchObject({ agent: agentSlug || null, model: modelSlug || null });
    await expect(bot).toBeEnabled();
  }
});
