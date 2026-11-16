import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "./electron-harness.js";

test.describe("Legacy IndexedDB recovery & versioned mutations", () => {
  test.use({ desktopOptions: { providers: "disabled" } });

  test("fresh client does not create the legacy IndexedDB database and every API mutation is versioned", async ({
    page,
  }) => {
    await expect(page.getByRole("heading", { name: "A week with intention" })).toBeVisible();

    const writes: { url: string; version: string | undefined }[] = [];
    page.on("request", (req) => {
      if (["POST", "PUT", "DELETE", "PATCH"].includes(req.method()) && req.url().includes("/api/")) {
        writes.push({
          url: req.url(),
          version: req.headers()["x-cadence-client-version"],
        });
      }
    });

    await page.getByLabel("Task title").fill("Versioned task");
    await page.getByRole("button", { name: "Add task", exact: true }).click();
    await expect(page.getByText("Versioned task", { exact: true })).toBeVisible();

    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) {
      expect(w.url).toContain("/api/v2/");
      expect(w.version).toBe("2");
    }

    const hasLegacyDb = await page.evaluate(async () =>
      (await indexedDB.databases()).some((d) => d.name === "CadenceLocalDb"),
    );
    expect(hasLegacyDb).toBe(false);
  });

  test("readonly legacy export includes files in isolated downloads directory and dismiss preserves every queue row", async ({
    desktop,
    page,
  }) => {
    await expect(page.getByRole("heading", { name: "A week with intention" })).toBeVisible();

    await page.evaluate(async () => {
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("CadenceLocalDb", 1);
        request.onupgradeneeded = () => {
          for (const store of ["syncOutbox", "pendingTakesOutbox", "deadLetterOutbox"]) {
            request.result.createObjectStore(store, { keyPath: "id" });
          }
        };
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction(["syncOutbox", "pendingTakesOutbox", "deadLetterOutbox"], "readwrite");
          for (const store of ["syncOutbox", "pendingTakesOutbox", "deadLetterOutbox"]) {
            tx.objectStore(store).put({
              id: store,
              file: new Blob(["unsent"], { type: "audio/midi" }),
              operation: "create",
            });
          }
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
        request.onerror = () => reject(request.error);
      });
    });

    await page.reload();
    await expect(page.getByRole("button", { name: "Export Legacy Offline Queue" })).toBeVisible();

    await page.getByRole("button", { name: "Export Legacy Offline Queue" }).click();

    interface ExportedLegacyQueue {
      database: string;
      stores: {
        syncOutbox: { id: string }[];
        pendingTakesOutbox: { id: string; file: { base64: string } }[];
        deadLetterOutbox: { id: string }[];
      };
    }

    let exported: ExportedLegacyQueue | undefined;
    await expect
      .poll(async () => {
        const files = await readdir(desktop.downloads);
        const target = files.find((f) => f === "cadence-legacy-offline-queue.json");
        if (!target) return false;
        try {
          exported = JSON.parse(
            await readFile(join(desktop.downloads, target), "utf8"),
          ) as ExportedLegacyQueue;
          return true;
        } catch {
          return false;
        }
      })
      .toBe(true);

    expect(exported?.database).toBe("CadenceLocalDb");
    expect(exported?.stores.syncOutbox[0]?.id).toBe("syncOutbox");
    expect(exported?.stores.pendingTakesOutbox[0]?.file.base64).toBe("dW5zZW50");
    expect(exported?.stores.deadLetterOutbox[0]?.id).toBe("deadLetterOutbox");

    await page.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(page.getByRole("button", { name: "Export Legacy Offline Queue" })).toHaveCount(0);

    const readCounts = async () =>
      page.evaluate(async () =>
        new Promise<number[]>((resolve, reject) => {
          const request = indexedDB.open("CadenceLocalDb");
          request.onsuccess = () => {
            const db = request.result;
            const tx = db.transaction(["syncOutbox", "pendingTakesOutbox", "deadLetterOutbox"], "readonly");
            const counts: number[] = [];
            for (const store of ["syncOutbox", "pendingTakesOutbox", "deadLetterOutbox"]) {
              const countReq = tx.objectStore(store).count();
              countReq.onsuccess = () => counts.push(countReq.result);
            }
            tx.oncomplete = () => {
              db.close();
              resolve(counts);
            };
            tx.onerror = () => reject(tx.error);
          };
          request.onerror = () => reject(request.error);
        }),
      );

    expect(await readCounts()).toEqual([1, 1, 1]);

    // Reloading proves rows remained intact in IndexedDB across dismiss.
    await page.reload();
    await expect(page.getByRole("button", { name: "Export Legacy Offline Queue" })).toBeVisible();
    expect(await readCounts()).toEqual([1, 1, 1]);
  });
});
