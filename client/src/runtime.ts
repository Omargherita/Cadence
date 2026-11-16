import type { CadenceDesktop } from "./desktop.js";

/** Retire existing web workers, but never register one on the desktop origin. */
export async function registerRetirementWorker(
  isDesktop: boolean | undefined,
  serviceWorker?: Pick<ServiceWorkerContainer, "getRegistrations" | "register">,
): Promise<void> {
  if (isDesktop || !serviceWorker) return;
  try {
    if ((await serviceWorker.getRegistrations()).length)
      await serviceWorker.register("/sw.js", {
        scope: "/",
        updateViaCache: "none",
      });
  } catch { /* Retirement is best effort, as in the web client. */ }
}

export function safeCitationUrl(value: string): string | undefined {
  if (/[\s\p{Cc}]/u.test(value)) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password)
      return url.href;
  } catch { /* Invalid citations must not become navigation targets. */ }
}

export async function openCitation(
  event: { preventDefault(): void },
  sourceUrl: string,
  desktop?: Pick<CadenceDesktop, "isDesktop" | "openExternal">,
): Promise<void> {
  const url = safeCitationUrl(sourceUrl);
  if (!url) {
    event.preventDefault();
    return;
  }
  if (!desktop?.isDesktop) return;
  event.preventDefault();
  try {
    await desktop.openExternal(url);
  } catch { /* Main also validates the URL and may refuse the handoff. */ }
}
