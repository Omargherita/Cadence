import { expect, test } from "./electron-harness.js";

test.describe("Planner & Kanban desktop workflow", () => {
  test.use({ desktopOptions: { providers: "disabled" } });

  test("Kanban pre-planning, pointer drag, day-of cancel and reopen, next-week task lock, editing, and SQL Server persistence", async ({
    desktop,
    page,
  }) => {
    await expect(page.getByRole("heading", { name: "A week with intention" })).toBeVisible();

    await page.getByLabel("Task title").fill("Scales before breakfast");
    await page.getByRole("button", { name: "Add task", exact: true }).click();
    await expect(page.getByTestId("column-todo")).toContainText("Scales before breakfast");
    await page.getByTestId("column-active").scrollIntoViewIfNeeded();

    const handle = page.getByRole("button", { name: "Drag Scales before breakfast" });
    const box = await handle.boundingBox();
    const target = await page.getByTestId("column-active").boundingBox();
    const startX = box!.x + box!.width / 2;
    const startY = box!.y + box!.height / 2;
    const dropX = target!.x + Math.min(80, target!.width * 0.25);
    const dropY = target!.y + 120;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 12, startY, { steps: 2 });
    await page.mouse.move(dropX, dropY, { steps: 15 });
    await page.mouse.up();
    await expect(page.getByTestId("column-active")).toContainText("Scales before breakfast");
    // @dnd-kit/core detaches its capture-phase click suppressor on a 50ms setTimeout after pointerup.
    await page.waitForTimeout(100);

    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByText("Canceled", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Reopen", exact: true }).click();
    await expect(page.getByTestId("column-todo")).toContainText("Scales before breakfast");

    await page.getByRole("button", { name: "Next week" }).click();
    await page.getByLabel("Task title").fill("Plan next study");
    await page.getByRole("button", { name: "Add task", exact: true }).click();
    await expect(page.getByTestId("column-todo")).toContainText("Plan next study");
    await expect(page.getByLabel("Status for Plan next study")).toBeDisabled();

    await page.getByRole("button", { name: "Edit task", exact: true }).click();
    await page.getByRole("dialog").getByLabel("Task title").fill("Edited study");
    await page.getByRole("button", { name: "Save task" }).click();
    await expect(page.getByTestId("column-todo")).toContainText("Edited study");

    const restartedPage = await desktop.restart({ providers: "disabled" });
    await expect(restartedPage.getByTestId("column-todo")).toContainText("Scales before breakfast");
    await restartedPage.getByRole("button", { name: "Next week" }).click();
    await expect(restartedPage.getByTestId("column-todo")).toContainText("Edited study");
  });
});
