import { expect, test } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({ server: { port: 0 }, logLevel: "error" });
  await server.listen();
});
test.afterAll(async () => { await server?.close(); });

test("board attribution and task editor use the registry", async ({ page }) => {
  const registry = { bots: { atlas: "Atlas Finch" }, models: { alpha: "Model Alpha" } };
  const tasks = [
    { title: "Fold the kite", agent: "atlas", model: "alpha" },
    { title: "Cut the sail", agent: "atlas", model: null },
    { title: "Trace the keel", agent: null, model: "alpha" },
    { title: "Wind the reel", agent: null, model: null },
    { title: "Tie the tail", agent: "atlas", model: "alpha" },
  ].map((row, i) => ({ ...row, id: i + 1, notes: "", parent_id: null, project_id: null,
    status: i === 4 ? "done" : "todo", completed_at: i === 4 ? new Date().toISOString() : null }));
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/tasks/4" && route.request().method() === "PATCH") {
      Object.assign(tasks[3], route.request().postDataJSON());
      await route.fulfill({ json: tasks[3] });
      return;
    }
    const json = path === "/api/tasks" ? tasks : path === "/api/registry" ? registry
      : path === "/api/agent-work" ? { waiting_on_dev: [] } : [];
    await route.fulfill({ json });
  });
  await page.route("**/health", route => route.fulfill({ json: { version: "test", schema_version: 9 } }));
  await page.goto(server.resolvedUrls!.local[0]);
  const card = (title: string) => page.getByRole("button", { name: new RegExp(title) });
  const both = "Worked on by Atlas Finch, model Model Alpha";
  for (const title of ["Fold the kite", "Tie the tail"]) {
    const button = card(title);
    await expect(button).toHaveAccessibleName(new RegExp(both));
    const chips = button.getByRole("img", { name: both });
    await expect(chips.getByText("AF", { exact: true })).toBeVisible();
    await expect(chips.getByText("Model Alpha", { exact: true })).toBeVisible();
  }
  await expect(page.getByRole("region", { name: "Done", exact: true }).getByRole("img", { name: both })).toBeVisible();
  await expect(card("Cut the sail").getByRole("img", { name: "Worked on by Atlas Finch", exact: true })).toHaveText("AF");
  await expect(card("Trace the keel").getByRole("img", { name: "Uses Model Alpha", exact: true })).toHaveText("Model Alpha");
  await expect(card("Wind the reel").getByRole("img")).toHaveCount(0);
  await card("Wind the reel").click();
  const bot = page.getByRole("combobox", { name: "Bot", exact: true });
  const model = page.getByRole("combobox", { name: "Model", exact: true });
  for (const [agentSlug, modelSlug] of [["atlas", "alpha"], ["", ""]]) {
    await bot.selectOption(agentSlug);
    await model.selectOption(modelSlug);
    const patched = page.waitForRequest(r => r.method() === "PATCH" && r.url().endsWith("/api/tasks/4"));
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect((await patched).postDataJSON()).toMatchObject({ agent: agentSlug || null, model: modelSlug || null });
    await expect(bot).toBeEnabled();
  }
});
