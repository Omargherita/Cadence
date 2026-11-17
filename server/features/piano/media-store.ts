import { assertSignalOwned } from "../../runtime-lock.js";
import { randomUUID } from "node:crypto";
import {
  readFile,
  mkdir,
  mkdtemp,
  copyFile,
  writeFile,
  rename,
  rm,
  readdir,
  lstat,
  realpath,
  open,
} from "node:fs/promises";
import { constants } from "node:fs";
import { resolve, join, relative, sep, dirname } from "node:path";
import { type Db, type DbExecutor, now } from "../../db/index.js";
// Check at invocation, after any awaited argument has resolved.
export function ownedFs(signal?: AbortSignal) {
  const guard = <T extends (...args: any[]) => any>(fn: T): T =>
    ((...args: Parameters<T>) => {
      assertSignalOwned(signal);
      return fn(...args);
    }) as T;
  return {
    mkdir: guard(mkdir), mkdtemp: guard(mkdtemp), copyFile: guard(copyFile),
    writeFile: guard(writeFile), rename: guard(rename), rm: guard(rm),
    readdir: guard(readdir), lstat: guard(lstat), realpath: guard(realpath),
    open: guard(open), readFile: guard(readFile),
    syncDir: (dir: string) => syncDir(dir, signal),
  };
}
const mediaSubtrees = ["sheets", "takes", "sheet-previews"];

/** Read-only guard: never infer that durable media is disposable from an empty DB. */
export async function assertMediaRecoverySafe(dataDir: string, db?: DbExecutor, signal?: AbortSignal) {
  assertSignalOwned(signal);
  const io = ownedFs(signal);
  if (db) {
    const existing = await db.queryOne<{ present: number }>(
      `SELECT TOP 1 1 AS present
       FROM (
         SELECT 1 AS x FROM dbo.media_assets
         UNION ALL
         SELECT 1 AS x FROM dbo.pieces
         UNION ALL
         SELECT 1 AS x FROM dbo.piece_preview_pages
       ) AS refs;`,
      [],
      signal,
    );
    if (existing) return;
  }
  const scan = async (dir: string): Promise<boolean> => {
    let entries;
    try {
      // Do not follow symlinks, including a subtree/root symlink.
      if ((await io.lstat(dir)).isSymbolicLink())
        throw new Error("Media symlinks forbidden during recovery");
      entries = await io.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    assertSignalOwned(signal);
    for (const entry of entries) {
      if (entry.name.startsWith(".staging-")) continue;
      if (entry.isDirectory()) {
        if (await scan(join(dir, entry.name))) return true;
      } else return true;
    }
    return false;
  };
  const root = resolve(dataDir, "media");
  try {
    if ((await io.lstat(root)).isSymbolicLink())
      throw new Error("Media root must not be a symlink");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  assertSignalOwned(signal);
  for (const subtree of mediaSubtrees) {
    if (await scan(join(root, subtree)))
      throw new Error(
        `Media recovery refused: ${db ? "empty" : "missing"} database with durable media in ${root}. Restore the matching database snapshot from backup or select the correct CADENCE_DATA_DIR, then restart. Media files have been left untouched.`,
      );
  }
  assertSignalOwned(signal);
}

export class MediaStore {
  readonly activeUploads = new Set<string>();
  readonly root: string;
  constructor(
    private database: Db,
    dataDir: string,
    private signal?: AbortSignal,
  ) {
    this.root = resolve(dataDir, "media");
  }
  // Re-check ownership on every access, including continuations after awaits.
  private get db() {
    assertSignalOwned(this.signal);
    return this.database;
  }
  private get io() { return ownedFs(this.signal); }
  async init() {
    for (const name of mediaSubtrees)
      await this.io.mkdir(join(this.root, name), { recursive: true });
    assertSignalOwned(this.signal);
  }
  async path(rel: string) {
    return this.safePath(rel, mediaSubtrees);
  }
  private async safePath(rel: string, subtrees: string[]) {
    const full = resolve(this.root, rel);
    if (
      !rel ||
      !subtrees.includes(relative(this.root, full).split(sep)[0]!) ||
      relative(this.root, full).startsWith("..") ||
      full === this.root
    )
      throw new Error("Unsafe media path");
    let cursor = this.root;
    for (const part of relative(this.root, full).split(sep)) {
      cursor = join(cursor, part);
      try {
        if ((await this.io.lstat(cursor)).isSymbolicLink())
          throw new Error("Media symlinks forbidden");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    const root = await this.io.realpath(this.root);
    if (root !== this.root) throw new Error("Media root must not be a symlink");
    assertSignalOwned(this.signal);
    return full;
  }
  async put<T>(
    kind: "sheet" | "take",
    ext: string,
    data: Buffer,
    commit: (tx: DbExecutor, id: string, rel: string) => Promise<T> | T,
  ): Promise<T> {
    assertSignalOwned(this.signal);
    const id = randomUUID(),
      rel = `${kind === "sheet" ? "sheets" : "takes"}/${id}.${ext}`,
      staging = `${kind === "sheet" ? "sheets" : "takes"}/.staging-${id}`;
    this.activeUploads.add(rel);
    this.activeUploads.add(staging);
    try {
      await this.db.execute(
        "INSERT INTO dbo.media_assets (id, relative_path, state, kind, created_at) VALUES (@p0, @p1, N'staging', @p2, @p3);",
        [id, rel, kind, now()],
        this.signal,
      );
      const staged = await this.path(staging),
        target = await this.path(rel);
      await this.io.writeFile(staged, data, { flag: "wx" });
      const handle = await this.io.open(staged, "r");
      try {
        assertSignalOwned(this.signal);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.io.rename(staged, target);
      await this.io.syncDir(dirname(target));
      return await this.db.transaction(
        async (tx) => {
          const value = await commit(tx, id, rel);
          await tx.execute(
            "UPDATE dbo.media_assets SET state = N'ready' WHERE id = @p0;",
            [id],
          );
          return value;
        },
        { signal: this.signal },
      );
    } catch (e) {
      if (this.signal?.aborted) throw e;
      // Under READ_COMMITTED_SNAPSHOT ON, acquire a locking read in a fresh SERIALIZABLE
      // transaction so SQL Server waits for any in-flight transaction's outcome before
      // deciding whether published media may be unlinked.
      let outcomeKnown = false;
      let committedReady = false;
      try {
        const row = await this.database.transaction(
          async (tx) =>
            tx.queryOne<{ state: string }>(
              "SELECT state FROM dbo.media_assets WITH (UPDLOCK, HOLDLOCK) WHERE id = @p0;",
              [id],
            ),
          { signal: this.signal },
        );
        outcomeKnown = true;
        committedReady = row?.state === "ready";
      } catch {
        // Locking query failed, timed out, or was aborted: preserve published media.
        outcomeKnown = false;
      }
      if (!this.signal?.aborted) {
        await this.io.rm(await this.path(staging), { force: true }).catch(() => {});
        if (outcomeKnown && !committedReady) {
          await this.io.rm(await this.path(rel), { force: true });
          await this.database
            .execute(
              "DELETE FROM dbo.media_assets WHERE id = @p0 AND state <> N'ready';",
              [id],
              this.signal,
            )
            .catch(() => {});
        }
      }
      throw e;
    } finally {
      this.activeUploads.delete(rel);
      this.activeUploads.delete(staging);
    }
  }
  async remove(id: string) {
    const row = await this.db.queryOne<{ relative_path: string }>(
      "SELECT relative_path FROM dbo.media_assets WHERE id = @p0;",
      [id],
      this.signal,
    );
    if (!row) return;
    await this.db.execute(
      "UPDATE dbo.media_assets SET state = N'deleting' WHERE id = @p0;",
      [id],
      this.signal,
    );
    await this.io.rm(await this.path(row.relative_path), { force: true });
    await this.db.execute(
      "DELETE FROM dbo.media_assets WHERE id = @p0;",
      [id],
      this.signal,
    );
  }
  async cleanupIncomplete() {
    const rows = await this.db.query<{ id: string; relative_path: string }>(
      "SELECT id, relative_path FROM dbo.media_assets WHERE state IN (N'staging', N'deleting');",
      [],
      this.signal,
    );
    for (const row of rows) {
      if (this.activeUploads.has(row.relative_path)) continue;
      await this.io.rm(await this.path(row.relative_path), { force: true });
      await this.db.execute(
        "DELETE FROM dbo.media_assets WHERE id = @p0;",
        [row.id],
        this.signal,
      );
    }
    await this.walk(async (rel, isDir) => {
      if (
        rel.split("/").some((s) => s.startsWith(".staging-")) &&
        !this.activeUploads.has(rel)
      ) {
        await this.io.rm(await this.path(rel), { recursive: isDir, force: true });
        return false;
      }
      return true;
    });
  }
  async sweep() {
    const rows = await this.db.query<{ relative_path: string }>(
      `SELECT relative_path FROM dbo.media_assets WHERE state = N'ready'
       UNION
       SELECT relative_path FROM dbo.piece_preview_pages WHERE state = N'ready';`,
      [],
      this.signal,
    );
    const refs = new Set<string>(rows.map((r) => r.relative_path));
    let quarantine: string | undefined;
    await this.walk(async (rel, isDir) => {
      if (!isDir && !refs.has(rel) && !this.activeUploads.has(rel)) {
        if (!quarantine) {
          const root = await this.safePath(".orphans", [".orphans"]);
          await this.io.mkdir(root, { recursive: true });
          // An exclusive directory prevents collisions, even within one millisecond.
          quarantine = relative(
            this.root,
            await this.io.mkdtemp(
              join(root, `${new Date().toISOString().replace(/:/g, "-")}-`),
            ),
          );
        }
        const source = await this.path(rel);
        const target = await this.safePath(`${quarantine}/${rel}`, [".orphans"]);
        await this.io.mkdir(dirname(target), { recursive: true });
        try {
          await this.io.rename(source, target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
          // Never remove the source until the exclusive copy is durable.
          await this.io.copyFile(source, target, constants.COPYFILE_EXCL);
          const handle = await this.io.open(target, "r");
          try {
            assertSignalOwned(this.signal);
            await handle.sync();
          } finally {
            await handle.close();
          }
          await this.io.syncDir(dirname(target));
          await this.io.rm(source);
        }
        await this.io.syncDir(dirname(target));
        await this.io.syncDir(dirname(source));
      }
      return true;
    });
  }
  private async walk(visit: (rel: string, isDir: boolean) => Promise<boolean>) {
    const walk = async (rel: string) => {
      for (const entry of await this.io.readdir(await this.path(rel), {
        withFileTypes: true,
      })) {
        const next = `${rel}/${entry.name}`;
        if (entry.isSymbolicLink()) {
          await this.io.rm(join(this.root, next), { force: true });
          continue;
        }
        if ((await visit(next, entry.isDirectory())) && entry.isDirectory())
          await walk(next);
      }
    };
    for (const dir of mediaSubtrees) await walk(dir);
    assertSignalOwned(this.signal);
  }
}
export async function syncDir(dir: string, signal?: AbortSignal) {
  assertSignalOwned(signal);
  const h = await open(dir, "r");
  try {
    assertSignalOwned(signal);
    await h.sync();
  } finally {
    await h.close();
  }
}
