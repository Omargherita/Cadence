import { describe, expect, it, vi } from "vitest";
import { openCitation, registerRetirementWorker, safeCitationUrl } from "../client/src/runtime.js";

function worker(registrations: ServiceWorkerRegistration[] = [{} as ServiceWorkerRegistration]) {
  return {
    getRegistrations: vi.fn(async () => registrations),
    register: vi.fn(async () => ({} as ServiceWorkerRegistration)),
  };
}

describe("service worker retirement", () => {
  it("does not inspect or register workers in desktop mode", async () => {
    const serviceWorker = worker();
    await registerRetirementWorker(true, serviceWorker);
    expect(serviceWorker.getRegistrations).not.toHaveBeenCalled();
    expect(serviceWorker.register).not.toHaveBeenCalled();
  });
  it("preserves web retirement registration when an old worker exists", async () => {
    const serviceWorker = worker();
    await registerRetirementWorker(undefined, serviceWorker);
    expect(serviceWorker.getRegistrations).toHaveBeenCalledOnce();
    expect(serviceWorker.register).toHaveBeenCalledExactlyOnceWith("/sw.js", {
      scope: "/", updateViaCache: "none",
    });
  });
  it("does not create a web registration when no old worker exists", async () => {
    const serviceWorker = worker([]);
    await registerRetirementWorker(false, serviceWorker);
    expect(serviceWorker.register).not.toHaveBeenCalled();
  });
  it("tolerates unsupported workers and failed inspection or registration", async () => {
    await expect(registerRetirementWorker(undefined)).resolves.toBeUndefined();
    const serviceWorker = worker();
    serviceWorker.getRegistrations.mockRejectedValueOnce(new Error("unavailable"));
    await expect(registerRetirementWorker(false, serviceWorker)).resolves.toBeUndefined();
    expect(serviceWorker.register).not.toHaveBeenCalled();
    serviceWorker.register.mockRejectedValueOnce(new Error("unavailable"));
    await expect(registerRetirementWorker(false, serviceWorker)).resolves.toBeUndefined();
  });
});

describe("citation navigation", () => {
  it("hands HTTPS citations to Electron and prevents renderer navigation", async () => {
    const event = { preventDefault: vi.fn() };
    const desktop = { isDesktop: true as const, openExternal: vi.fn(async () => {}) };
    const url = "https://example.com/reference?q=piano#source";
    await openCitation(event, url, desktop);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(desktop.openExternal).toHaveBeenCalledExactlyOnceWith(url);
  });
  it("leaves safe web citations to the anchor's normal target", async () => {
    const event = { preventDefault: vi.fn() };
    await openCitation(event, "https://example.com/reference");
    expect(event.preventDefault).not.toHaveBeenCalled();
  });
  it.each([
    "http://example.com/", "javascript:alert(1)", "data:text/html,hello",
    "file:///tmp/score", "blob:https://example.com/id", "/reference",
    "not a url", "https://user:secret@example.com/", "https://example.com/\n",
  ])("blocks unsafe citation %s in desktop and web modes", async url => {
    const desktop = { isDesktop: true as const, openExternal: vi.fn(async () => {}) };
    expect(safeCitationUrl(url)).toBeUndefined();
    for (const bridge of [desktop, undefined]) {
      const event = { preventDefault: vi.fn() };
      await openCitation(event, url, bridge);
      expect(event.preventDefault).toHaveBeenCalledOnce();
    }
    expect(desktop.openExternal).not.toHaveBeenCalled();
  });
  it("handles a refused desktop handoff without navigating the renderer", async () => {
    const event = { preventDefault: vi.fn() };
    const desktop = { isDesktop: true as const, openExternal: vi.fn(async () => { throw new Error("denied"); }) };
    await expect(openCitation(event, "https://example.com/", desktop)).resolves.toBeUndefined();
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });
});
