import { expect, test, type Locator } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";

const longProject = "Field guide illustrations and print production";
// Long enough to wrap even in the full-width Today task list at 1440px.
const longTitle = "Confirm the paper stock, the foldout map dimensions and the endpaper colors with the printer, then check the bleed on every spread before sending the illustrated field guide to press";
const projects = [{ id: 1, title: "Spring issue", status: "active" }, { id: 2, title: longProject, status: "paused" }];
const tasks = [
  { title: "Choose cover stock", project_id: null },
  { title: "Lay out field guide", project_id: 1, status: "in_progress" },
  { title: "Set the map scale", project_id: 1, parent_id: 2 },
  { title: longTitle, project_id: 2, status: "waiting" },
  { title: "Label the proofs", project_id: 2 },
  { title: "Check index entries", project_id: null },
  { title: "Trim sample pages", project_id: 1 },
  { title: "Pack the display copies", project_id: 1 },
].map((task, i) => ({ id: i + 1, notes: "", is_today: true, status: "todo", parent_id: null, ...task }));

const done = { ...tasks[1], id: 9, title: "Sketch the trail map", status: "done", is_today: false };
const projectTasks = [...tasks.filter(task => task.project_id === 1), done];

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({ server: { port: 0 }, logLevel: "error" });
  await server.listen();
});
test.afterAll(async () => { await server?.close(); });

async function box(locator: Locator) {
  return locator.evaluate(el => el.getBoundingClientRect().toJSON() as DOMRect);
}

for (const width of [1440, 390]) {
  test(`shared controls align across Today rows at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      const json = path === "/api/tasks" ? [...tasks, done] : path === "/api/projects" ? projects
        : path === "/api/projects/1" ? { ...projects[0], status: "active", tasks: projectTasks, progress: { done: 1, total: 4, percent: 25 } }
        : path === "/api/ideas" ? []
        : path === "/api/briefing/morning" ? { status: "unconfigured", payload: null } : { waiting_on_dev: [] };
      return route.fulfill({ json });
    });
    await page.route("**/health", route => route.fulfill({ json: { version: "test", schema_version: 6 } }));
    const { local: [base] } = server.resolvedUrls!;
    await page.goto(new URL("today", base).href);
    const rows = page.getByRole("region", { name: "Active tasks" }).getByRole("listitem");
    await expect(rows).toHaveCount(tasks.length);
    await page.evaluate(() => document.fonts.ready);
    for (const key of ["j", "j", "x", "k"]) await page.keyboard.press(key);
    await expect(rows.nth(1).getByText("Selected", { exact: true })).toBeVisible();
    await expect(rows.first().getByRole("button", { name: "Edit Choose cover stock" })).toBeFocused();
    await expect(rows.nth(2)).toContainText("Subtask of Lay out field guide");
    const project = page.getByLabel(`Project for ${longTitle}`, { exact: true });
    await expect(project).toHaveAttribute("title", longProject);
    await expect(project).toHaveCSS("text-overflow", "ellipsis");
    expect((await box(rows.getByText(longTitle, { exact: true }))).height).toBeGreaterThan(25);

    let columns: number[] | undefined;
    for (const { title } of tasks) {
      const edit = page.getByRole("button", { name: `Edit ${title}`, exact: true });
      const row = rows.filter({ has: edit });
      const controls = [row.getByLabel(`Project for ${title}`), row.getByLabel(`Status for ${title}`),
        row.getByLabel(`Today for ${title}`), row.getByRole("button", { name: "Notes & checklist" })];
      const rects = await Promise.all(controls.map(box));
      columns ??= rects.map(rect => rect.left);
      const editBox = await box(edit);
      const rowBox = await box(row);
      for (const [i, rect] of rects.entries()) {
        expect(Math.abs(rect.left - columns[i])).toBeLessThanOrEqual(1);
        if (i > 0) expect(rect.left).toBeGreaterThanOrEqual(rects[i - 1].right);
        expect(rect.right).toBeLessThanOrEqual(rowBox.right);
        if (width === 390) {
          expect(rect.height).toBeGreaterThanOrEqual(44);
          expect(rect.top).toBe(rects[0].top);
          expect(rect.top).toBeGreaterThanOrEqual(editBox.bottom);
          expect(rect.bottom).toBeLessThanOrEqual(rowBox.bottom);
        } else {
          expect(rect.left).toBeGreaterThanOrEqual(editBox.right);
        }
      }
      if (width === 390) {
        expect(editBox.right).toBeGreaterThanOrEqual(rects[3].right);
        expect(editBox.height).toBeGreaterThanOrEqual(44);
        expect((await box(row.getByRole("checkbox"))).height).toBeGreaterThanOrEqual(44);
      }
    }
    if (width === 390) {
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      const shortcuts = page.getByRole("banner").getByRole("button", { name: "Shortcuts" });
      await expect(shortcuts).toBeInViewport();
      expect((await box(shortcuts)).bottom).toBeLessThanOrEqual((await box(rows.first())).top);
    }

    // Today excludes completed tasks. Their shared row is visible on the project.
    await page.goto(new URL("projects/1", base).href);
    await page.getByText("Done and cancelled (1)", { exact: true }).click();
    await expect(page.getByRole("checkbox", { name: `Reopen ${done.title}` })).toBeChecked();
    const projectRows = page.locator("li[data-task-id]");
    await expect(projectRows).toHaveCount(projectTasks.length);
    for (const name of [/^Project for /, /^Status for /, /^Today for /, /^Notes & checklist$/]) {
      const controls = projectRows.getByLabel(name);
      await expect(controls).toHaveCount(projectTasks.length);
      const edges = await controls.evaluateAll(elements => elements.map(el => el.getBoundingClientRect().left));
      expect(Math.max(...edges) - Math.min(...edges)).toBeLessThanOrEqual(1);
    }
    await page.getByRole("link", { name: "Manage tasks" }).click();
    await expect(page).toHaveURL(new URL("tasks", base).href);
    await expect(page.getByRole("group", { name: "Task board" })).toBeVisible();
  });
}
