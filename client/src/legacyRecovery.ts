const stores = ["syncOutbox", "pendingTakesOutbox", "deadLetterOutbox"];
export type LegacyQueue = {
  database: "CadenceLocalDb";
  exportedAt: string;
  stores: Record<string, unknown[]>;
};
export async function inspectLegacyQueue(): Promise<LegacyQueue | null> {
  if (!("indexedDB" in window)) return null;
  // databases() avoids creating an absent legacy DB. The fallback aborts any upgrade.
  if (
    indexedDB.databases &&
    !(await indexedDB.databases()).some((d) => d.name === "CadenceLocalDb")
  )
    return null;
  const db = await new Promise<IDBDatabase | null>((resolve, reject) => {
    const request = indexedDB.open("CadenceLocalDb");
    request.onupgradeneeded = () => {
      request.transaction?.abort();
      resolve(null);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      request.error?.name === "AbortError"
        ? resolve(null)
        : reject(request.error);
  });
  if (!db) return null;
  try {
    const found = stores.filter((s) => db.objectStoreNames.contains(s));
    if (!found.length) return null;
    const rows = await new Promise<Record<string, unknown[]>>(
      (resolve, reject) => {
        const tx = db.transaction(found, "readonly"),
          result: Record<string, unknown[]> = {};
        for (const name of found) {
          const r = tx.objectStore(name).getAll();
          r.onsuccess = () => {
            result[name] = r.result;
          };
        }
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      },
    );
    return Object.values(rows).some((r) => r.length)
      ? {
          database: "CadenceLocalDb",
          exportedAt: new Date().toISOString(),
          stores: rows,
        }
      : null;
  } finally {
    db.close();
  }
}
async function serialize(value: unknown): Promise<unknown> {
  if (value instanceof Blob) {
    const bytes = new Uint8Array(await value.arrayBuffer());
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return {
      kind: "Blob",
      type: value.type,
      name: value instanceof File ? value.name : undefined,
      base64: btoa(binary),
    };
  }
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    const bytes =
      value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return { kind: "bytes", data: Array.from(bytes) };
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return Promise.all(value.map(serialize));
  if (value && typeof value === "object")
    return Object.fromEntries(
      await Promise.all(
        Object.entries(value).map(async ([k, v]) => [k, await serialize(v)]),
      ),
    );
  return value;
}
export async function exportLegacyQueue(queue: LegacyQueue) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(await serialize(queue), null, 2)], {
      type: "application/json",
    }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "cadence-legacy-offline-queue.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
