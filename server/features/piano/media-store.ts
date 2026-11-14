import { randomUUID } from "node:crypto";
import {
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
import { type Db, immediate, now } from "../../db/index.js";
const mediaSubtrees = ["sheets", "takes", "sheet-previews"];

/** Read-only guard: never infer that durable media is disposable from an empty DB. */
export async function assertMediaRecoverySafe(dataDir: string, db?: Db) {
  if (
    db &&
    db.prepare(
      "SELECT 1 FROM media_assets UNION ALL SELECT 1 FROM pieces UNION ALL SELECT 1 FROM piece_preview_pages LIMIT 1",
    ).get()
  ) return;
  const scan = async (dir: string): Promise<boolean> => {
    let entries;
    try {
      // Do not follow symlinks, including a subtree/root symlink.
      if ((await lstat(dir)).isSymbolicLink())
        throw new Error("Media symlinks forbidden during recovery");
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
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
    if ((await lstat(root)).isSymbolicLink())
      throw new Error("Media root must not be a symlink");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const subtree of mediaSubtrees) {
    if (await scan(join(root, subtree)))
      throw new Error(
        `Media recovery refused: ${db ? "empty" : "missing"} database with durable media in ${root}. Restore the matching db/app.db from backup or select the correct CADENCE_DATA_DIR, then restart. Media files have been left untouched.`,
      );
  }
}

export class MediaStore {
  readonly activeUploads = new Set<string>();
  readonly root: string;
  constructor(
    private db: Db,
    dataDir: string,
  ) {
    this.root = resolve(dataDir, "media");
  }
  async init() {
    for (const name of mediaSubtrees)
      await mkdir(join(this.root, name), { recursive: true });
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
        if ((await lstat(cursor)).isSymbolicLink())
          throw new Error("Media symlinks forbidden");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    const root = await realpath(this.root);
    if (root !== this.root) throw new Error("Media root must not be a symlink");
    return full;
  }
  async put<T>(
    kind: "sheet" | "take",
    ext: string,
    data: Buffer,
    commit: (id: string, rel: string) => T,
  ): Promise<T> {
    const id = randomUUID(),
      rel = `${kind === "sheet" ? "sheets" : "takes"}/${id}.${ext}`,
      staging = `${kind === "sheet" ? "sheets" : "takes"}/.staging-${id}`;
    this.activeUploads.add(rel);
    this.activeUploads.add(staging);
    this.db
      .prepare("INSERT INTO media_assets VALUES(?,?,'staging',?,?)")
      .run(id, rel, kind, now());
    try {
      const staged = await this.path(staging),
        target = await this.path(rel);
      await writeFile(staged, data, { flag: "wx" });
      const handle = await open(staged, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(staged, target);
      await syncDir(dirname(target));
      return immediate(this.db, () => {
        const value = commit(id, rel);
        this.db
          .prepare("UPDATE media_assets SET state='ready' WHERE id=?")
          .run(id);
        return value;
      });
    } catch (e) {
      await rm(await this.path(staging), { force: true });
      await rm(await this.path(rel), { force: true });
      this.db.prepare("DELETE FROM media_assets WHERE id=?").run(id);
      throw e;
    } finally {
      this.activeUploads.delete(rel);
      this.activeUploads.delete(staging);
    }
  }
  async remove(id: string) {
    const row = this.db
      .prepare("SELECT relative_path FROM media_assets WHERE id=?")
      .get(id) as { relative_path: string } | undefined;
    if (!row) return;
    this.db
      .prepare("UPDATE media_assets SET state='deleting' WHERE id=?")
      .run(id);
    await rm(await this.path(row.relative_path), { force: true });
    this.db.prepare("DELETE FROM media_assets WHERE id=?").run(id);
  }
  async cleanupIncomplete() {
    for (const row of this.db
      .prepare(
        "SELECT id,relative_path FROM media_assets WHERE state IN ('staging','deleting')",
      )
      .all() as { id: string; relative_path: string }[]) {
      if (this.activeUploads.has(row.relative_path)) continue;
      await rm(await this.path(row.relative_path), { force: true });
      this.db.prepare("DELETE FROM media_assets WHERE id=?").run(row.id);
    }
    await this.walk(async (rel, isDir) => {
      if (
        rel.split("/").some((s) => s.startsWith(".staging-")) &&
        !this.activeUploads.has(rel)
      ) {
        await rm(await this.path(rel), { recursive: isDir, force: true });
        return false;
      }
      return true;
    });
  }
  async sweep() {
    const refs = new Set<string>(
      (
        this.db
          .prepare(
            "SELECT relative_path FROM media_assets WHERE state='ready' UNION SELECT relative_path FROM piece_preview_pages WHERE state='ready'",
          )
          .all() as { relative_path: string }[]
      ).map((r) => r.relative_path),
    );
    let quarantine: string | undefined;
    await this.walk(async (rel, isDir) => {
      if (!isDir && !refs.has(rel) && !this.activeUploads.has(rel)) {
        if (!quarantine) {
          const root = await this.safePath(".orphans", [".orphans"]);
          await mkdir(root, { recursive: true });
          // An exclusive directory prevents collisions, even within one millisecond.
          quarantine = relative(
            this.root,
            await mkdtemp(
              join(root, `${new Date().toISOString().replace(/:/g, "-")}-`),
            ),
          );
        }
        const source = await this.path(rel);
        const target = await this.safePath(`${quarantine}/${rel}`, [".orphans"]);
        await mkdir(dirname(target), { recursive: true });
        try {
          await rename(source, target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
          // Never remove the source until the exclusive copy is durable.
          await copyFile(source, target, constants.COPYFILE_EXCL);
          const handle = await open(target, "r");
          try {
            await handle.sync();
          } finally {
            await handle.close();
          }
          await syncDir(dirname(target));
          await rm(source);
        }
        await syncDir(dirname(target));
        await syncDir(dirname(source));
      }
      return true;
    });
  }
  private async walk(visit: (rel: string, isDir: boolean) => Promise<boolean>) {
    const walk = async (rel: string) => {
      for (const entry of await readdir(await this.path(rel), {
        withFileTypes: true,
      })) {
        const next = `${rel}/${entry.name}`;
        if (entry.isSymbolicLink()) {
          await rm(join(this.root, next), { force: true });
          continue;
        }
        if ((await visit(next, entry.isDirectory())) && entry.isDirectory())
          await walk(next);
      }
    };
    for (const dir of mediaSubtrees) await walk(dir);
  }
}
export async function syncDir(dir: string) {
  const h = await open(dir, "r");
  try {
    await h.sync();
  } finally {
    await h.close();
  }
}
