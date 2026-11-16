import { expect, test } from "./electron-harness.js";

test.describe("Desktop service-worker exclusion", () => {
  test.use({ desktopOptions: { providers: "disabled" } });

  test("registers zero service workers on Electron startup and makes no /sw.js requests on reload", async ({
    page,
  }) => {
    await expect(page.getByRole("link", { name: "Cadence" })).toBeVisible();

    // Check immediately after initial mount (before reload) that Electron registered no service worker.
    const initialState = await page.evaluate(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return {
        isDesktop: window.cadenceDesktop?.isDesktop === true,
        registrations: "serviceWorker" in navigator ? (await navigator.serviceWorker.getRegistrations()).length : 0,
        hasRootRegistration:
          "serviceWorker" in navigator ? (await navigator.serviceWorker.getRegistration("/")) !== undefined : false,
        hasController: "serviceWorker" in navigator ? navigator.serviceWorker.controller !== null : false,
      };
    });
    expect(initialState).toEqual({
      isDesktop: true,
      registrations: 0,
      hasRootRegistration: false,
      hasController: false,
    });

    const swRequests: string[] = [];
    page.on("request", (req) => {
      if (new URL(req.url()).pathname === "/sw.js") swRequests.push(req.url());
    });

    await page.reload();
    await expect(page.getByRole("link", { name: "Cadence" })).toBeVisible();

    const reloadedState = await page.evaluate(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return {
        registrations: "serviceWorker" in navigator ? (await navigator.serviceWorker.getRegistrations()).length : 0,
        hasRootRegistration:
          "serviceWorker" in navigator ? (await navigator.serviceWorker.getRegistration("/")) !== undefined : false,
        hasController: "serviceWorker" in navigator ? navigator.serviceWorker.controller !== null : false,
      };
    });
    expect(reloadedState).toEqual({
      registrations: 0,
      hasRootRegistration: false,
      hasController: false,
    });
    expect(swRequests).toEqual([]);
  });
});
