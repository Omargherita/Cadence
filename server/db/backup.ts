import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeSync,
  chmodSync,
  fsyncSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import {
  config as loadAppConfig,
  loadDesktopRuntimeEnv,
  validateDbConfig,
  type DbConfig,
} from "../config.js";
import {
  acquireRuntimeLock,
  assertSignalOwned,
  RuntimeLockError,
  type RuntimeLock,
} from "../runtime-lock.js";
import {
  acquireDbRuntimeLock,
  now,
  openMssqlDb,
  type Db,
  type DbExecutor,
  type DbRuntimeLock,
} from "./client.js";
import { APP_TABLES, runMigrations, TAKE_COLUMNS } from "./schema.js";

export class RestoreInvariantError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RestoreInvariantError";
  }
}

export class RestoreSignalError extends Error {
  readonly signalName: string;
  constructor(signalName: string) {
    super(`Restore interrupted by signal ${signalName}`);
    this.name = "RestoreSignalError";
    this.signalName = signalName;
  }
}

export type RestorePhase =
  | "preparing"
  | "pre_commit"
  | "commit_dispatched"
  | "committed"
  | "rolling_back"
  | "rolled_back";

export interface RestoreJournal {
  generation: string;
  phase: RestorePhase;
  dataDir: string;
  targetServer: string;
  targetPort: number;
  targetDatabase: string;
  bundle: string;
  staging: string;
  archive: string;
  hadLiveMedia: boolean;
}

export type AppTableName = (typeof APP_TABLES)[number];

export interface DatabaseSnapshot {
  format: "cadence-mssql-snapshot-v1";
  schemaVersion: number;
  exportedAt: string;
  tables: Record<AppTableName, Array<Record<string, unknown>>>;
}

export interface BackupFileLock {
  readonly signal: AbortSignal;
  readonly dataDir: string;
  readonly held: boolean;
  readonly pid: number | undefined;
  release(): Promise<void>;
}

export interface CoordinatorOwnership {
  readonly signal: AbortSignal;
  readonly dataDir: string;
  readonly held: boolean;
  readonly runtimeLock: RuntimeLock;
  readonly backupLock: BackupFileLock;
  readonly dbLock: DbRuntimeLock;
  release(): Promise<void>;
}

export interface BackupCoordinatorHooks {
  onOwnershipAcquired?: (ownership: CoordinatorOwnership) => void | Promise<void>;
  afterStagingMedia?: () => void | Promise<void>;
  afterArchiveExport?: () => void | Promise<void>;
  afterPreparingJournal?: () => void | Promise<void>;
  afterPendingGenerationSet?: () => void | Promise<void>;
  afterPreCommitJournal?: () => void | Promise<void>;
  afterRenameLiveToArchive?: () => void | Promise<void>;
  afterRenameStagingToLive?: () => void | Promise<void>;
  afterSwapFsync?: () => void | Promise<void>;
  insideTxAfterDataWrite?: () => void | Promise<void>;
  afterCommitDispatchedJournal?: () => void | Promise<void>;
  afterCommitTx?: () => void | Promise<void>;
  afterCommittedJournal?: () => void | Promise<void>;
  afterFenceCleared?: () => void | Promise<void>;
  afterPartialStagingRemoval?: () => void | Promise<void>;
  afterRollingBackJournal?: () => void | Promise<void>;
  afterRollbackRename1?: () => void | Promise<void>;
  afterRollbackRename2?: () => void | Promise<void>;
  afterRolledBackJournal?: () => void | Promise<void>;
  insideReconcileTxBeforeFenceClear?: () => void | Promise<void>;
  afterReconcileTxBeforeCommit?: () => void | Promise<void>;
  afterReconcileCommittedJournal?: () => void | Promise<void>;
  afterReconcileRollingBackJournal?: () => void | Promise<void>;
  afterReconcileRollbackRename1?: () => void | Promise<void>;
  afterReconcileRollbackRename2?: () => void | Promise<void>;
  afterReconcileRolledBackJournal?: () => void | Promise<void>;
  afterReconcileTxCommit?: () => void | Promise<void>;
}

export interface BackupStatusResult {
  state: "uninitialized" | "initialized";
  schemaVersion: number | null;
  generation: string | null;
  committedAt: string | null;
  pendingGeneration: string | null;
  pendingStartedAt: string | null;
  hasDurableMedia: boolean;
  durableMediaCount: number;
}

export interface RestoreCoordinateResult {
  generation: string;
  bundle: string;
  dataDir: string;
  archive: string;
  wasInitialized: boolean;
  hadLiveMedia: boolean;
}

export interface ReconcileResult {
  status: "committed" | "not_committed" | "unresolved";
  generation?: string;
  reason?: string;
}

interface RestoreStateRow {
  generation: string | null;
  committed_at: string | null;
  pending_generation: string | null;
  pending_started_at: string | null;
}

const V4_TABLES = ["practice_days", "piece_progress", "practice_sessions", "point_coaching_state"] as const;

export const TABLE_COLUMNS: Record<AppTableName, readonly string[]> = {
  tasks: [
    "id",
    "title",
    "finished",
    "completed_at",
    "canceled_at",
    "created_at",
    "updated_at",
    "planned_date",
    "board_status",
  ],
  task_events: ["id", "task_id", "event_type", "occurred_at", "snapshot_json"],
  week_baselines: [
    "id",
    "week_start",
    "starts_at",
    "kind",
    "tasks_json",
    "frozen_at",
    "created_at",
  ],
  weekly_reports: [
    "id",
    "week_start",
    "trigger_type",
    "status",
    "claim_token",
    "lease_expires_at",
    "attempts",
    "result_json",
    "error",
    "read_at",
    "created_at",
    "updated_at",
  ],
  media_assets: ["id", "relative_path", "state", "kind", "created_at"],
  pieces: [
    "id",
    "title",
    "file_type",
    "sheet_asset_id",
    "page_count",
    "total_measures",
    "preview_status",
    "next_take_number",
    "last_applied_take_number",
    "created_at",
    "composer",
    "genre",
  ],
  piece_preview_jobs: [
    "id",
    "piece_id",
    "expected_pages_json",
    "target_paths_json",
    "is_initial_job",
    "status",
    "error",
    "attempts",
    "updated_at",
  ],
  piece_preview_pages: ["piece_id", "page_number", "relative_path", "state"],
  piece_score_measures: ["piece_id", "measure_number", "content_json"],
  takes: TAKE_COLUMNS,
  improvement_points: [
    "id",
    "piece_id",
    "category",
    "facet",
    "text",
    "status",
    "version",
    "source_take_id",
    "created_at",
    "updated_at",
  ],
  teacher_requests: [
    "id",
    "piece_id",
    "passage_json",
    "score_coverage",
    "result_json",
    "created_at",
  ],
  practice_days: [
    "practice_date",
    "piece_id",
    "source",
    "note",
    "occurred_at",
  ],
  piece_progress: [
    "piece_id",
    "current_section",
    "current_measure_start",
    "current_measure_end",
    "current_page",
    "learned_sections_json",
    "status_note",
    "version",
    "tips_cache_key",
    "tips_json",
    "tips_generated_at",
    "updated_at",
  ],
  practice_sessions: [
    "id",
    "piece_id",
    "selected_point_id",
    "selected_point_version",
    "suggestion_json",
    "disposition",
    "created_at",
    "responded_at",
  ],
  point_coaching_state: [
    "point_id",
    "passage_json",
    "snoozed_until",
    "last_suggested_at",
    "last_dismissed_at",
    "last_completed_at",
    "cache_key",
    "cached_coaching_json",
    "updated_at",
  ],
};

const TABLE_ORDER_BY: Record<AppTableName, string> = {
  tasks: "id",
  task_events: "id",
  week_baselines: "id",
  weekly_reports: "id",
  media_assets: "id",
  pieces: "id",
  piece_preview_jobs: "id",
  piece_preview_pages: "piece_id, page_number",
  piece_score_measures: "piece_id, measure_number",
  takes: "id",
  improvement_points: "id",
  teacher_requests: "id",
  practice_days: "practice_date",
  piece_progress: "piece_id",
  practice_sessions: "id",
  point_coaching_state: "point_id",
};

const PROTECTED_ROOTS = ["media", "db", "backups", "restore-archives"] as const;
const STAGING_NAME_RE = /^\.restore-staging-[A-Za-z0-9._-]+$/;
const ARCHIVE_NAME_RE = /^pre-restore-[A-Za-z0-9._-]+$/;
const VALID_PHASES = new Set<RestorePhase>([
  "preparing",
  "pre_commit",
  "commit_dispatched",
  "committed",
  "rolling_back",
  "rolled_back",
]);
const READY_SUBTREES = new Set(["sheets", "takes", "sheet-previews"]);
const activeBackupLocks = new Set<string>();
const BACKUP_LOCK_READY = "CADENCE_BACKUP_LOCK_READY\n";

function lstatSafe(targetPath: string) {
  return lstatSync(targetPath, { throwIfNoEntry: false });
}

function normalizePosixClean(rawPath: string, label: string): string {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new RestoreInvariantError(`${label} must be a non-empty path`);
  }
  if (rawPath.includes("\0") || rawPath.includes("~")) {
    throw new RestoreInvariantError(`${label} contains forbidden characters`);
  }
  if (!isAbsolute(rawPath)) {
    throw new RestoreInvariantError(`${label} must be an absolute path: ${rawPath}`);
  }
  let stripped = rawPath;
  while (stripped.length > 1 && stripped.endsWith("/")) {
    stripped = stripped.slice(0, -1);
  }
  const segments = stripped.slice(1).split("/").filter((s) => s.length > 0);
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      throw new RestoreInvariantError(`${label} must not contain '.' or '..' segments: ${rawPath}`);
    }
  }
  return "/" + segments.join("/");
}

/**
 * Pure read-only segment-by-segment symlink check from filesystem root down to targetPath.
 * Never creates directories or follows symlinks.
 */
export function assertSymlinkFreeAncestry(
  rawPath: string,
  label: string,
  opts?: { mustExist?: boolean; expectedType?: "dir" | "file" },
): string {
  const clean = normalizePosixClean(rawPath, label);
  const rootStat = lstatSafe("/");
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new RestoreInvariantError(`Filesystem root invalid while checking ${label}`);
  }
  const parts = clean === "/" ? [] : clean.slice(1).split("/");
  let cur = "";
  let stoppedAtMissing = false;
  for (let i = 0; i < parts.length; i++) {
    cur = `${cur}/${parts[i]}`;
    const isLeaf = i === parts.length - 1;
    let st;
    try {
      st = lstatSafe(cur);
    } catch (err) {
      throw new RestoreInvariantError(
        `Unsafe path component at ${cur} (${label}): ${(err as Error).message}`,
        { cause: err },
      );
    }
    if (!st) {
      if (opts?.mustExist) {
        throw new RestoreInvariantError(`${label} does not exist: ${clean}`);
      }
      stoppedAtMissing = true;
      break;
    }
    if (st.isSymbolicLink()) {
      throw new RestoreInvariantError(`Symlink forbidden in ${label} path at ${cur}`);
    }
    if (!isLeaf) {
      if (!st.isDirectory()) {
        throw new RestoreInvariantError(`Non-directory ancestor in ${label} path at ${cur}`);
      }
    } else if (opts?.expectedType === "dir" && !st.isDirectory()) {
      throw new RestoreInvariantError(`${label} must be a directory: ${clean}`);
    } else if (opts?.expectedType === "file" && !st.isFile()) {
      throw new RestoreInvariantError(`${label} must be a regular file: ${clean}`);
    } else if (!opts?.expectedType && !st.isDirectory() && !st.isFile()) {
      throw new RestoreInvariantError(`${label} has unsupported file type: ${clean}`);
    }
  }
  if (stoppedAtMissing && opts?.mustExist) {
    throw new RestoreInvariantError(`${label} does not exist: ${clean}`);
  }
  return clean;
}

function isSameOrDescendant(child: string, parent: string): boolean {
  if (child === parent) return true;
  return child.startsWith(parent === "/" ? "/" : `${parent}/`);
}

function pathsOverlap(a: string, b: string): boolean {
  return isSameOrDescendant(a, b) || isSameOrDescendant(b, a);
}

function assertNoSymlinksInside(dirPath: string, label: string): void {
  const rootStat = lstatSafe(dirPath);
  if (!rootStat) {
    throw new RestoreInvariantError(`${label} missing: ${dirPath}`);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new RestoreInvariantError(`${label} must be a non-symlink directory: ${dirPath}`);
  }
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(current, entry.name);
      const st = lstatSafe(full);
      if (!st) continue;
      if (st.isSymbolicLink()) {
        throw new RestoreInvariantError(`Symlink forbidden inside ${label}: ${full}`);
      }
      if (st.isDirectory()) {
        stack.push(full);
      } else if (!st.isFile()) {
        throw new RestoreInvariantError(`Unsupported file type inside ${label}: ${full}`);
      }
    }
  }
}

export function fsyncFileDescriptorOnly(filePath: string): void {
  const st = lstatSafe(filePath);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new RestoreInvariantError(`Cannot fsync non-regular file: ${filePath}`);
  }
  const fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function fsyncDirOnly(dirPath: string): void {
  const st = lstatSafe(dirPath);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw new RestoreInvariantError(`Cannot fsync non-directory: ${dirPath}`);
  }
  const fd = openSync(
    dirPath,
    fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
  );
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Recursively flushes regular file descriptors and directory descriptors.
 */
export function fsyncPath(...fileOrDirs: string[]): void {
  for (const target of fileOrDirs) {
    const st = lstatSafe(target);
    if (!st) {
      throw new RestoreInvariantError(`Cannot fsync missing path: ${target}`);
    }
    if (st.isSymbolicLink()) {
      throw new RestoreInvariantError(`Cannot fsync symlink path: ${target}`);
    }
    if (st.isFile()) {
      fsyncFileDescriptorOnly(target);
      fsyncDirOnly(dirname(target));
      continue;
    }
    if (!st.isDirectory()) {
      throw new RestoreInvariantError(`Cannot fsync unsupported file type: ${target}`);
    }
    const postOrderDirs: string[] = [];
    const stack: Array<{ path: string; expanded: boolean }> = [{ path: target, expanded: false }];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.expanded) {
        postOrderDirs.push(node.path);
        continue;
      }
      stack.push({ path: node.path, expanded: true });
      const entries = readdirSync(node.path, { withFileTypes: true });
      for (const entry of entries) {
        const child = join(node.path, entry.name);
        const childStat = lstatSafe(child);
        if (!childStat || childStat.isSymbolicLink()) continue;
        if (childStat.isFile()) {
          fsyncFileDescriptorOnly(child);
        } else if (childStat.isDirectory()) {
          stack.push({ path: child, expanded: false });
        }
      }
    }
    for (const dir of postOrderDirs) {
      fsyncDirOnly(dir);
    }
  }
}

export function atomicWriteFile(filePath: string, content: string | Buffer): void {
  const parent = dirname(filePath);
  const existing = lstatSafe(filePath);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new RestoreInvariantError(`Refusing atomic write over non-regular/symlink path: ${filePath}`);
  }
  const tmpPath = join(
    parent,
    `.tmp-${posix.basename(filePath)}-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = openSync(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, filePath);
    renamed = true;
    fsyncDirOnly(parent);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    if (!renamed) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  }
}

async function acquireBackupFileLock(
  canonicalDataDir: string,
  options?: { onLost?: () => void },
): Promise<BackupFileLock> {
  if (activeBackupLocks.has(canonicalDataDir)) {
    throw new RuntimeLockError(`Backup lock already held for ${canonicalDataDir}`);
  }
  const lockPath = join(canonicalDataDir, ".backup.lock");
  const lockStat = lstatSafe(lockPath);
  if (lockStat && (lockStat.isSymbolicLink() || !lockStat.isFile())) {
    throw new RuntimeLockError(`Unsafe .backup.lock path (must be a regular file): ${lockPath}`);
  }
  activeBackupLocks.add(canonicalDataDir);
  let started = false;
  try {
    const holder = spawn(
      "/usr/bin/flock",
      [
        "-n",
        "--no-fork",
        lockPath,
        "/bin/sh",
        "-c",
        `trap '' TERM INT HUP; printf '${BACKUP_LOCK_READY}'; exec /bin/cat >/dev/null`,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    started = true;
    const controller = new AbortController();
    let failure: Error | undefined;
    let acquired = false;
    let held = false;
    let releasing: Promise<void> | undefined;

    const lost = () => {
      held = false;
      if (acquired && !releasing && !controller.signal.aborted) {
        controller.abort(new RuntimeLockError(`Backup lock lost for ${canonicalDataDir}`));
        options?.onLost?.();
      }
    };

    holder.once("exit", lost);
    const exited = new Promise<void>((resolve) => {
      holder.once("error", (err) => {
        failure = err;
      });
      holder.once("close", () => {
        lost();
        activeBackupLocks.delete(canonicalDataDir);
        resolve();
      });
    });

    holder.stdin.on("error", () => {});
    let output = "";
    let diagnostics = "";
    holder.stderr.on("data", (chunk: Buffer) => {
      diagnostics += chunk.toString();
    });

    await new Promise<void>((resolve, reject) => {
      holder.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes(BACKUP_LOCK_READY)) {
          resolve();
        }
      });
      void exited.then(() => {
        reject(
          new RuntimeLockError(
            `Could not acquire backup lock for ${canonicalDataDir}${diagnostics ? `: ${diagnostics.trim()}` : " (already held or holder exited)"}`,
            failure ? { cause: failure } : undefined,
          ),
        );
      });
    });

    acquired = true;
    held = true;
    return {
      signal: controller.signal,
      dataDir: canonicalDataDir,
      get held() {
        return held;
      },
      get pid() {
        return holder.pid;
      },
      release() {
        return (releasing ??= (async () => {
          holder.stdin.end();
          await exited;
        })());
      },
    };
  } catch (error) {
    if (!started) {
      activeBackupLocks.delete(canonicalDataDir);
    }
    throw error;
  }
}

export async function acquireCoordinatorOwnership(
  dataDir: string,
  dbCfg: DbConfig,
  options?: { onLost?: () => void; dbLockResource?: string; heartbeatMs?: number },
): Promise<CoordinatorOwnership> {
  validateDbConfig(dbCfg);
  const cleanDataDir = assertSymlinkFreeAncestry(dataDir, "dataDir");
  const existingData = lstatSafe(cleanDataDir);
  if (existingData && (existingData.isSymbolicLink() || !existingData.isDirectory())) {
    throw new RuntimeLockError(`dataDir must be a non-symlink directory: ${cleanDataDir}`);
  }

  const ownershipController = new AbortController();
  let releasing = false;
  let runtimeLock: RuntimeLock | undefined;
  let backupLock: BackupFileLock | undefined;
  let dbLock: DbRuntimeLock | undefined;

  const triggerLost = (reason: string) => {
    if (!releasing && !ownershipController.signal.aborted) {
      ownershipController.abort(new RuntimeLockError(reason));
      options?.onLost?.();
    }
  };

  const releaseAll = async () => {
    releasing = true;
    await Promise.allSettled([
      dbLock?.release(),
      backupLock?.release(),
      runtimeLock?.release(),
    ]);
  };

  try {
    runtimeLock = await acquireRuntimeLock(cleanDataDir, {
      onLost: () => triggerLost(`Runtime lock lost for ${cleanDataDir}`),
    });
    const canonicalDataDir = runtimeLock.dataDir;
    const runtimeLockFileStat = lstatSafe(join(canonicalDataDir, ".runtime.lock"));
    if (
      runtimeLockFileStat &&
      (runtimeLockFileStat.isSymbolicLink() || !runtimeLockFileStat.isFile())
    ) {
      throw new RuntimeLockError(`Unsafe .runtime.lock in ${canonicalDataDir}`);
    }
    if (ownershipController.signal.aborted) {
      throw ownershipController.signal.reason;
    }

    backupLock = await acquireBackupFileLock(canonicalDataDir, {
      onLost: () => triggerLost(`Backup lock lost for ${canonicalDataDir}`),
    });
    if (ownershipController.signal.aborted) {
      throw ownershipController.signal.reason;
    }

    dbLock = await acquireDbRuntimeLock(dbCfg, {
      resource: options?.dbLockResource ?? "cadence_runtime_owner",
      heartbeatMs: options?.heartbeatMs,
      onLost: () => triggerLost(`SQL Server runtime lock lost for ${dbCfg.database}`),
    });
    if (ownershipController.signal.aborted) {
      throw ownershipController.signal.reason;
    }

    const rLock = runtimeLock;
    const bLock = backupLock;
    const dLock = dbLock;

    return {
      signal: ownershipController.signal,
      dataDir: canonicalDataDir,
      get held() {
        return (
          !releasing &&
          !ownershipController.signal.aborted &&
          rLock.held &&
          bLock.held &&
          dLock.held
        );
      },
      runtimeLock: rLock,
      backupLock: bLock,
      dbLock: dLock,
      async release(): Promise<void> {
        await releaseAll();
      },
    };
  } catch (err) {
    await releaseAll();
    if (err instanceof RuntimeLockError) {
      throw err;
    }
    throw new RuntimeLockError((err as Error).message, { cause: err });
  }
}

/**
 * Pure read-only path, staging, archive, and bundle validator.
 * Never creates missing directories or follows symlinks.
 */
export function validateCoordinatorPaths(
  dataDir: string,
  stagingPath: string,
  archivePath: string,
  bundlePath?: string,
): {
  dataDir: string;
  stagingPath: string;
  archivePath: string;
  bundlePath?: string;
} {
  const canonicalData = assertSymlinkFreeAncestry(dataDir, "dataDir", {
    expectedType: "dir",
  });
  const canonicalStaging = assertSymlinkFreeAncestry(stagingPath, "stagingPath", {
    expectedType: "dir",
  });
  const canonicalArchive = assertSymlinkFreeAncestry(archivePath, "archivePath", {
    expectedType: "dir",
  });

  // Protected roots inside DATA: if absent allow without creating; if present require non-symlink dir.
  const protectedPaths: Record<(typeof PROTECTED_ROOTS)[number], string> = {
    media: join(canonicalData, "media"),
    db: join(canonicalData, "db"),
    backups: join(canonicalData, "backups"),
    "restore-archives": join(canonicalData, "restore-archives"),
  };
  for (const name of PROTECTED_ROOTS) {
    const p = protectedPaths[name];
    const st = lstatSafe(p);
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new RestoreInvariantError(
          `Protected root ${name} must be a non-symlink directory: ${p}`,
        );
      }
    }
  }

  // Naming & structural exclusivity for STAGING and ARCHIVE.
  if (posix.dirname(canonicalStaging) !== canonicalData) {
    throw new RestoreInvariantError(
      `stagingPath must be an immediate child of ${canonicalData}: ${canonicalStaging}`,
    );
  }
  const stagingName = posix.basename(canonicalStaging);
  if (!STAGING_NAME_RE.test(stagingName)) {
    throw new RestoreInvariantError(
      `stagingPath basename invalid (${STAGING_NAME_RE.source}): ${canonicalStaging}`,
    );
  }

  if (posix.dirname(canonicalArchive) !== protectedPaths["restore-archives"]) {
    throw new RestoreInvariantError(
      `archivePath must be an immediate child of ${protectedPaths["restore-archives"]}: ${canonicalArchive}`,
    );
  }
  const archiveName = posix.basename(canonicalArchive);
  if (!ARCHIVE_NAME_RE.test(archiveName)) {
    throw new RestoreInvariantError(
      `archivePath basename invalid (${ARCHIVE_NAME_RE.source}): ${canonicalArchive}`,
    );
  }

  if (canonicalStaging === canonicalArchive) {
    throw new RestoreInvariantError("stagingPath and archivePath must be distinct");
  }
  for (const name of PROTECTED_ROOTS) {
    if (pathsOverlap(canonicalStaging, protectedPaths[name])) {
      throw new RestoreInvariantError(`stagingPath overlaps DATA/${name}: ${canonicalStaging}`);
    }
    if (name !== "restore-archives" && pathsOverlap(canonicalArchive, protectedPaths[name])) {
      throw new RestoreInvariantError(`archivePath overlaps DATA/${name}: ${canonicalArchive}`);
    }
  }

  let canonicalBundle: string | undefined;
  if (bundlePath !== undefined) {
    canonicalBundle = assertSymlinkFreeAncestry(bundlePath, "bundlePath", {
      expectedType: "dir",
    });
    if (canonicalBundle === canonicalData) {
      throw new RestoreInvariantError(`bundlePath must not equal DATA: ${canonicalBundle}`);
    }
    if (isSameOrDescendant(canonicalData, canonicalBundle)) {
      throw new RestoreInvariantError(`bundlePath must not contain DATA: ${canonicalBundle}`);
    }
    if (canonicalBundle === protectedPaths.backups) {
      throw new RestoreInvariantError(
        `bundlePath must not equal DATA/backups: ${canonicalBundle}`,
      );
    }
    for (const forbidden of [
      protectedPaths.media,
      protectedPaths.db,
      protectedPaths["restore-archives"],
      canonicalStaging,
      canonicalArchive,
    ]) {
      if (pathsOverlap(canonicalBundle, forbidden)) {
        throw new RestoreInvariantError(
          `bundlePath overlaps protected path ${forbidden}: ${canonicalBundle}`,
        );
      }
    }
    if (pathsOverlap(canonicalBundle, canonicalData)) {
      const backupsPrefix = `${protectedPaths.backups}/`;
      if (!canonicalBundle.startsWith(backupsPrefix)) {
        throw new RestoreInvariantError(
          `bundlePath inside DATA must be a strict descendant of DATA/backups: ${canonicalBundle}`,
        );
      }
    }
  }

  return {
    dataDir: canonicalData,
    stagingPath: canonicalStaging,
    archivePath: canonicalArchive,
    bundlePath: canonicalBundle,
  };
}

export function validateSafeStagingDisposable(
  dataDir: string,
  stagingPath: string,
  archivePath: string,
  bundlePath?: string,
): void {
  const { stagingPath: canonicalStaging } = validateCoordinatorPaths(
    dataDir,
    stagingPath,
    archivePath,
    bundlePath,
  );
  const st = lstatSafe(canonicalStaging);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new RestoreInvariantError(
      `stagingPath must be a non-symlink directory: ${canonicalStaging}`,
    );
  }
  assertNoSymlinksInside(canonicalStaging, "stagingPath");
}

export function validateSafeMediaRelativePath(rel: unknown): string {
  if (typeof rel !== "string" || rel.length === 0) {
    throw new RestoreInvariantError("Referenced media relative_path must be a non-empty string");
  }
  if (/[\x00-\x1f\x7f]/.test(rel)) {
    throw new RestoreInvariantError(`Unsafe control character in media relative_path: ${JSON.stringify(rel)}`);
  }
  if (rel.endsWith("/") || rel.includes("//") || rel.includes("\\")) {
    throw new RestoreInvariantError(`Unsafe slashes in media relative_path: ${rel}`);
  }
  const parts = rel.split("/");
  if (parts.length < 2 || !READY_SUBTREES.has(parts[0]!)) {
    throw new RestoreInvariantError(`Unsafe media subtree in relative_path: ${rel}`);
  }
  for (const part of parts) {
    if (
      part === "" ||
      part === "." ||
      part === ".." ||
      part === ".orphans" ||
      part.startsWith(".staging-")
    ) {
      throw new RestoreInvariantError(`Unsafe segment '${part}' in media relative_path: ${rel}`);
    }
  }
  return rel;
}

function assertValidJsonString(value: unknown, label: string): void {
  if (typeof value !== "string") {
    throw new RestoreInvariantError(`${label} must be a JSON string`);
  }
  try {
    JSON.parse(value);
  } catch (err) {
    throw new RestoreInvariantError(`${label} is invalid JSON: ${(err as Error).message}`, {
      cause: err,
    });
  }
}

export function validateSnapshotData(raw: unknown): {
  snapshot: DatabaseSnapshot;
  readyRelativePaths: string[];
} {
  if (!raw || typeof raw !== "object") {
    throw new RestoreInvariantError("Snapshot must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== "cadence-mssql-snapshot-v1") {
    throw new RestoreInvariantError(`Unsupported snapshot format: ${String(obj.format)}`);
  }
  if (
    typeof obj.schemaVersion !== "number" ||
    !Number.isInteger(obj.schemaVersion) ||
    obj.schemaVersion < 3
  ) {
    throw new RestoreInvariantError(
      `Snapshot schemaVersion must be >= 3 (got ${String(obj.schemaVersion)})`,
    );
  }
  if (!obj.tables || typeof obj.tables !== "object") {
    throw new RestoreInvariantError("Snapshot missing tables object");
  }
  const tablesObj: Record<string, unknown> = { ...obj.tables };
  if (obj.schemaVersion === 3) {
    for (const name of V4_TABLES) {
      if (!(name in tablesObj)) tablesObj[name] = [];
    }
  }
  for (const table of APP_TABLES) {
    if (!Array.isArray(tablesObj[table])) {
      throw new RestoreInvariantError(`Snapshot missing array for table '${table}'`);
    }
  }

  const tables = tablesObj as Record<AppTableName, Array<Record<string, unknown>>>;

  const taskIds = new Set<string>();
  for (const row of tables.tasks) {
    if (typeof row.id !== "string" || !row.id) {
      throw new RestoreInvariantError("Invalid tasks.id in snapshot");
    }
    if (taskIds.has(row.id)) {
      throw new RestoreInvariantError(`Duplicate tasks.id in snapshot: ${row.id}`);
    }
    taskIds.add(row.id);
  }

  const taskEventIds = new Set<number>();
  for (const row of tables.task_events) {
    if (typeof row.id !== "number" || !Number.isSafeInteger(row.id)) {
      throw new RestoreInvariantError("Invalid task_events.id in snapshot");
    }
    if (taskEventIds.has(row.id)) {
      throw new RestoreInvariantError(`Duplicate task_events.id in snapshot: ${row.id}`);
    }
    taskEventIds.add(row.id);
    if (typeof row.task_id !== "string" || !taskIds.has(row.task_id)) {
      throw new RestoreInvariantError(`FK violation: task_events.task_id '${String(row.task_id)}' missing from tasks`);
    }
    assertValidJsonString(row.snapshot_json, `task_events(${row.id}).snapshot_json`);
  }

  for (const row of tables.week_baselines) {
    assertValidJsonString(row.tasks_json, `week_baselines(${String(row.id)}).tasks_json`);
  }

  for (const row of tables.weekly_reports) {
    if (row.result_json !== null && row.result_json !== undefined) {
      assertValidJsonString(row.result_json, `weekly_reports(${String(row.id)}).result_json`);
    }
  }

  const mediaAssetIds = new Set<string>();
  const mediaAssetPaths = new Set<string>();
  const readySet = new Set<string>();
  for (const row of tables.media_assets) {
    if (typeof row.id !== "string" || !row.id) {
      throw new RestoreInvariantError("Invalid media_assets.id in snapshot");
    }
    if (mediaAssetIds.has(row.id)) {
      throw new RestoreInvariantError(`Duplicate media_assets.id in snapshot: ${row.id}`);
    }
    mediaAssetIds.add(row.id);
    const rel = validateSafeMediaRelativePath(row.relative_path);
    if (mediaAssetPaths.has(rel)) {
      throw new RestoreInvariantError(`Duplicate media_assets.relative_path in snapshot: ${rel}`);
    }
    mediaAssetPaths.add(rel);
    if (row.state === "ready") {
      readySet.add(rel);
    }
  }

  const pieceIds = new Set<string>();
  for (const row of tables.pieces) {
    if (typeof row.id !== "string" || !row.id) {
      throw new RestoreInvariantError("Invalid pieces.id in snapshot");
    }
    if (pieceIds.has(row.id)) {
      throw new RestoreInvariantError(`Duplicate pieces.id in snapshot: ${row.id}`);
    }
    pieceIds.add(row.id);
  }

  for (const row of tables.piece_preview_jobs) {
    if (typeof row.piece_id !== "string" || !pieceIds.has(row.piece_id)) {
      throw new RestoreInvariantError(
        `FK violation: piece_preview_jobs.piece_id '${String(row.piece_id)}' missing from pieces`,
      );
    }
    assertValidJsonString(
      row.expected_pages_json,
      `piece_preview_jobs(${String(row.id)}).expected_pages_json`,
    );
    assertValidJsonString(
      row.target_paths_json,
      `piece_preview_jobs(${String(row.id)}).target_paths_json`,
    );
  }

  const previewPaths = new Set<string>();
  for (const row of tables.piece_preview_pages) {
    if (typeof row.piece_id !== "string" || !pieceIds.has(row.piece_id)) {
      throw new RestoreInvariantError(
        `FK violation: piece_preview_pages.piece_id '${String(row.piece_id)}' missing from pieces`,
      );
    }
    const rel = validateSafeMediaRelativePath(row.relative_path);
    if (previewPaths.has(rel)) {
      throw new RestoreInvariantError(
        `Duplicate piece_preview_pages.relative_path in snapshot: ${rel}`,
      );
    }
    previewPaths.add(rel);
    if (row.state === "ready") {
      readySet.add(rel);
    }
  }

  for (const row of tables.piece_score_measures) {
    if (typeof row.piece_id !== "string" || !pieceIds.has(row.piece_id)) {
      throw new RestoreInvariantError(
        `FK violation: piece_score_measures.piece_id '${String(row.piece_id)}' missing from pieces`,
      );
    }
    assertValidJsonString(
      row.content_json,
      `piece_score_measures(${String(row.piece_id)},${String(row.measure_number)}).content_json`,
    );
  }

  const takeIds = new Set<string>();
  for (const row of tables.takes) {
    if (typeof row.id !== "string" || !row.id) {
      throw new RestoreInvariantError("Invalid takes.id in snapshot");
    }
    if (takeIds.has(row.id)) {
      throw new RestoreInvariantError(`Duplicate takes.id in snapshot: ${row.id}`);
    }
    takeIds.add(row.id);
    if (typeof row.piece_id !== "string" || !pieceIds.has(row.piece_id)) {
      throw new RestoreInvariantError(
        `FK violation: takes.piece_id '${String(row.piece_id)}' missing from pieces`,
      );
    }
    if (typeof row.asset_id !== "string" || !mediaAssetIds.has(row.asset_id)) {
      throw new RestoreInvariantError(
        `FK violation: takes.asset_id '${String(row.asset_id)}' missing from media_assets`,
      );
    }
    assertValidJsonString(row.passage_json, `takes(${row.id}).passage_json`);
    if (row.telemetry_json !== null && row.telemetry_json !== undefined) {
      assertValidJsonString(row.telemetry_json, `takes(${row.id}).telemetry_json`);
    }
    if (row.analysis_json !== null && row.analysis_json !== undefined) {
      assertValidJsonString(row.analysis_json, `takes(${row.id}).analysis_json`);
    }
    assertValidJsonString(row.conflict_notes_json, `takes(${row.id}).conflict_notes_json`);
  }

  for (const row of tables.improvement_points) {
    if (typeof row.piece_id !== "string" || !pieceIds.has(row.piece_id)) {
      throw new RestoreInvariantError(
        `FK violation: improvement_points.piece_id '${String(row.piece_id)}' missing from pieces`,
      );
    }
    if (row.source_take_id !== null && row.source_take_id !== undefined) {
      if (typeof row.source_take_id !== "string" || !takeIds.has(row.source_take_id)) {
        throw new RestoreInvariantError(
          `FK violation: improvement_points.source_take_id '${String(row.source_take_id)}' missing from takes`,
        );
      }
    }
  }

  for (const table of ["practice_days", "piece_progress", "practice_sessions"] as const) {
    for (const row of tables[table]) {
      if (table === "practice_days" && row.piece_id === null) continue;
      if (typeof row.piece_id !== "string" || !pieceIds.has(row.piece_id)) {
        throw new RestoreInvariantError(`FK violation: ${table}.piece_id missing from pieces`);
      }
    }
  }
  for (const row of tables.practice_days) {
    if (row.source !== "manual" && row.source !== "take" && row.source !== "coaching") {
      throw new RestoreInvariantError("Invalid practice_days.source");
    }
  }
  for (const row of tables.piece_progress) {
    assertValidJsonString(row.learned_sections_json, "piece_progress.learned_sections_json");
    if (row.tips_json !== null) assertValidJsonString(row.tips_json, "piece_progress.tips_json");
  }
  const dispositions = new Set(["pending", "dismissed", "snoozed", "completed", "empty"]);
  for (const row of tables.practice_sessions) {
    if (row.disposition !== null && (typeof row.disposition !== "string" || !dispositions.has(row.disposition))) {
      throw new RestoreInvariantError("Invalid practice_sessions.disposition");
    }
    if (row.suggestion_json !== null) assertValidJsonString(row.suggestion_json, "practice_sessions.suggestion_json");
  }
  const pointIds = new Set(tables.improvement_points.map((row) => row.id));
  for (const row of tables.point_coaching_state) {
    if (typeof row.point_id !== "string" || !pointIds.has(row.point_id)) {
      throw new RestoreInvariantError("FK violation: point_coaching_state.point_id missing from improvement_points");
    }
    if (row.passage_json !== null) assertValidJsonString(row.passage_json, "point_coaching_state.passage_json");
    if (row.cached_coaching_json !== null) assertValidJsonString(row.cached_coaching_json, "point_coaching_state.cached_coaching_json");
  }

  for (const row of tables.teacher_requests) {
    if (typeof row.piece_id !== "string" || !pieceIds.has(row.piece_id)) {
      throw new RestoreInvariantError(
        `FK violation: teacher_requests.piece_id '${String(row.piece_id)}' missing from pieces`,
      );
    }
    assertValidJsonString(row.passage_json, `teacher_requests(${String(row.id)}).passage_json`);
    assertValidJsonString(row.result_json, `teacher_requests(${String(row.id)}).result_json`);
  }

  return {
    snapshot: { ...obj, tables } as DatabaseSnapshot,
    readyRelativePaths: [...readySet].sort(),
  };
}

function assertReadyMediaFilesPresent(mediaRoot: string, readyRelativePaths: string[], label: string): void {
  assertNoSymlinksInside(mediaRoot, label);
  for (const rel of readyRelativePaths) {
    validateSafeMediaRelativePath(rel);
    const parts = rel.split("/");
    let cur = mediaRoot;
    for (let i = 0; i < parts.length; i++) {
      cur = join(cur, parts[i]!);
      const st = lstatSafe(cur);
      if (!st) {
        throw new RestoreInvariantError(`Missing ready media file in ${label}: ${rel}`);
      }
      if (st.isSymbolicLink()) {
        throw new RestoreInvariantError(`Symlink in ready media path (${label}): ${rel}`);
      }
      if (i < parts.length - 1) {
        if (!st.isDirectory()) {
          throw new RestoreInvariantError(`Non-directory parent in ready media path (${label}): ${rel}`);
        }
      } else if (!st.isFile()) {
        throw new RestoreInvariantError(`Ready media path is not a regular file (${label}): ${rel}`);
      }
    }
  }
}

function isNonSymlinkDir(dirPath: string): boolean {
  const st = lstatSafe(dirPath);
  return !!st && !st.isSymbolicLink() && st.isDirectory();
}

function pathExistsLstat(targetPath: string): boolean {
  return lstatSafe(targetPath) !== undefined;
}

export function validateRollbackTopology(journal: RestoreJournal): void {
  const {
    dataDir: DATA,
    stagingPath: STAGING,
    archivePath: ARCHIVE,
  } = validateCoordinatorPaths(journal.dataDir, journal.staging, journal.archive, journal.bundle);

  const stagingMedia = join(STAGING, "media");
  const liveMedia = join(DATA, "media");
  const archiveMedia = join(ARCHIVE, "media");

  for (const [label, mediaPath] of [
    ["STAGING/media", stagingMedia],
    ["DATA/media", liveMedia],
    ["ARCHIVE/media", archiveMedia],
  ] as const) {
    if (pathExistsLstat(mediaPath)) {
      assertNoSymlinksInside(mediaPath, label);
    }
  }

  const sExists = pathExistsLstat(stagingMedia);
  const dExists = pathExistsLstat(liveMedia);
  const aExists = pathExistsLstat(archiveMedia);

  if (!journal.hadLiveMedia) {
    const valid =
      (sExists && !dExists && !aExists) ||
      (!sExists && dExists && !aExists);
    if (!valid) {
      throw new RestoreInvariantError(
        `Invalid rollback topology for hadLiveMedia=false: (S=${sExists}, D=${dExists}, A=${aExists})`,
      );
    }
  } else {
    const valid =
      (sExists && dExists && !aExists) ||
      (sExists && !dExists && aExists) ||
      (!sExists && dExists && aExists);
    if (!valid) {
      throw new RestoreInvariantError(
        `Invalid rollback topology for hadLiveMedia=true: (S=${sExists}, D=${dExists}, A=${aExists})`,
      );
    }
  }
}

export async function rollbackMediaIdempotently(
  journal: RestoreJournal,
  signal?: AbortSignal,
  hooks?: Pick<BackupCoordinatorHooks, "afterRollbackRename1" | "afterRollbackRename2">,
): Promise<void> {
  validateRollbackTopology(journal);

  const DATA = journal.dataDir;
  const STAGING = journal.staging;
  const ARCHIVE = journal.archive;
  const stagingMedia = join(STAGING, "media");
  const liveMedia = join(DATA, "media");
  const archiveMedia = join(ARCHIVE, "media");

  if (!journal.hadLiveMedia) {
    if (!pathExistsLstat(stagingMedia) && pathExistsLstat(liveMedia)) {
      assertSignalOwned(signal);
      renameSync(liveMedia, stagingMedia);
      fsyncPath(STAGING, DATA);
      await hooks?.afterRollbackRename1?.();
    }
  } else {
    // Step R1: move restored DATA/media back to STAGING/media only if STAGING/media is absent.
    if (!pathExistsLstat(stagingMedia) && pathExistsLstat(liveMedia)) {
      assertSignalOwned(signal);
      renameSync(liveMedia, stagingMedia);
      fsyncPath(STAGING, DATA);
      await hooks?.afterRollbackRename1?.();
    }
    // Step R2: move pre-restore ARCHIVE/media back to DATA/media if ARCHIVE/media exists and DATA/media is absent.
    if (pathExistsLstat(archiveMedia) && !pathExistsLstat(liveMedia)) {
      assertSignalOwned(signal);
      renameSync(archiveMedia, liveMedia);
      fsyncPath(liveMedia, DATA, ARCHIVE);
      await hooks?.afterRollbackRename2?.();
    }
  }

  if (pathExistsLstat(archiveMedia)) {
    throw new RestoreInvariantError("Rollback post-condition failed: ARCHIVE/media still exists");
  }
  if (!isNonSymlinkDir(stagingMedia)) {
    throw new RestoreInvariantError("Rollback post-condition failed: STAGING/media missing");
  }
  if (journal.hadLiveMedia && !isNonSymlinkDir(liveMedia)) {
    throw new RestoreInvariantError("Rollback post-condition failed: DATA/media missing");
  }
  if (!journal.hadLiveMedia && pathExistsLstat(liveMedia)) {
    throw new RestoreInvariantError("Rollback post-condition failed: DATA/media still exists");
  }
}

export async function validateCommittedMedia(
  tx: DbExecutor,
  journal: RestoreJournal,
): Promise<void> {
  const {
    dataDir: DATA,
    stagingPath: STAGING,
    archivePath: ARCHIVE,
    bundlePath: BUNDLE,
  } = validateCoordinatorPaths(journal.dataDir, journal.staging, journal.archive, journal.bundle);

  const liveMedia = join(DATA, "media");
  const archiveMedia = join(ARCHIVE, "media");
  const stagingMedia = join(STAGING, "media");

  if (!isNonSymlinkDir(liveMedia)) {
    throw new RestoreInvariantError(`Committed DATA/media missing or invalid: ${liveMedia}`);
  }
  assertNoSymlinksInside(liveMedia, "DATA/media");

  const readyRows = await tx.query<{ relative_path: string }>(
    `
SELECT relative_path FROM dbo.media_assets WHERE state = N'ready'
UNION
SELECT relative_path FROM dbo.piece_preview_pages WHERE state = N'ready';
`,
  );
  const readyPaths = readyRows.map((r) => validateSafeMediaRelativePath(r.relative_path));
  assertReadyMediaFilesPresent(liveMedia, readyPaths, "DATA/media");

  if (journal.hadLiveMedia) {
    if (!isNonSymlinkDir(archiveMedia)) {
      throw new RestoreInvariantError(
        `Committed ARCHIVE/media missing when hadLiveMedia=true: ${archiveMedia}`,
      );
    }
    assertNoSymlinksInside(archiveMedia, "ARCHIVE/media");
  } else if (pathExistsLstat(archiveMedia)) {
    throw new RestoreInvariantError(
      `Committed ARCHIVE/media unexpectedly present when hadLiveMedia=false: ${archiveMedia}`,
    );
  }

  if (pathExistsLstat(stagingMedia)) {
    throw new RestoreInvariantError(
      `Committed STAGING/media unexpectedly present: ${stagingMedia}`,
    );
  }

  const stateRow = await tx.queryOne<{ pending_generation: string | null }>(
    "SELECT pending_generation FROM dbo.restore_state WHERE id = 1;",
  );
  if (!stateRow) {
    throw new RestoreInvariantError("Missing dbo.restore_state row id=1 during validateCommittedMedia");
  }
  if (stateRow.pending_generation === null) {
    validateSafeStagingDisposable(DATA, STAGING, ARCHIVE, BUNDLE);
  } else {
    if (!isNonSymlinkDir(STAGING)) {
      throw new RestoreInvariantError(
        `STAGING directory missing or invalid while pending_generation is set: ${STAGING}`,
      );
    }
    assertNoSymlinksInside(STAGING, "STAGING");
  }
}

async function exportSnapshotInTx(tx: DbExecutor): Promise<{
  snapshot: DatabaseSnapshot;
  readyRelativePaths: string[];
}> {
  const objCheck = await tx.queryOne<{
    migObj: number | null;
    restoreObj: number | null;
  }>(
    "SELECT OBJECT_ID(N'dbo.schema_migrations', N'U') AS migObj, OBJECT_ID(N'dbo.restore_state', N'U') AS restoreObj;",
  );
  if (!objCheck || objCheck.migObj == null || objCheck.restoreObj == null) {
    throw new RestoreInvariantError(
      "Database is uninitialized (dbo.schema_migrations or dbo.restore_state missing)",
    );
  }

  const verRow = await tx.queryOne<{ maxVersion: number | null }>(
    "SELECT MAX(version) AS maxVersion FROM dbo.schema_migrations;",
  );
  const schemaVersion = verRow?.maxVersion;
  if (typeof schemaVersion !== "number" || !Number.isInteger(schemaVersion) || schemaVersion < 3) {
    throw new RestoreInvariantError(
      `Database schemaVersion must be >= 3 before export (got ${String(schemaVersion)})`,
    );
  }

  const stateRow = await tx.queryOne<RestoreStateRow>(
    "SELECT generation, committed_at, pending_generation, pending_started_at FROM dbo.restore_state WHERE id = 1;",
  );
  if (!stateRow) {
    throw new RestoreInvariantError("dbo.restore_state row id=1 missing");
  }
  if (stateRow.pending_generation !== null) {
    throw new RestoreInvariantError(
      `Cannot export while restore is pending (pending_generation=${stateRow.pending_generation})`,
    );
  }

  const tables = {} as Record<AppTableName, Array<Record<string, unknown>>>;
  for (const table of APP_TABLES) {
    if (schemaVersion === 3 && V4_TABLES.some((name) => name === table)) {
      tables[table] = [];
      continue;
    }
    const cols = TABLE_COLUMNS[table].join(", ");
    const orderBy = TABLE_ORDER_BY[table];
    tables[table] = await tx.query<Record<string, unknown>>(
      `SELECT ${cols} FROM dbo.${table} ORDER BY ${orderBy};`,
    );
  }

  const candidate: DatabaseSnapshot = {
    format: "cadence-mssql-snapshot-v1",
    schemaVersion,
    exportedAt: now(),
    tables,
  };
  return validateSnapshotData(candidate);
}

export async function getBackupStatus(opts: {
  dataDir: string;
  dbConfig: DbConfig;
}): Promise<BackupStatusResult> {
  validateDbConfig(opts.dbConfig);
  const cleanData = assertSymlinkFreeAncestry(opts.dataDir, "dataDir", {
    expectedType: "dir",
  });
  const mediaRoot = join(cleanData, "media");
  const mediaStat = lstatSafe(mediaRoot);
  let hasDurableMedia = false;
  let durableMediaCount = 0;

  if (mediaStat) {
    if (mediaStat.isSymbolicLink() || !mediaStat.isDirectory()) {
      throw new RestoreInvariantError(`Unsafe media directory: ${mediaRoot}`);
    }
    const stack = [mediaRoot];
    while (stack.length > 0) {
      const current = stack.pop()!;
      const entries = readdirSync(current, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith(".staging-") || entry.name === ".orphans") continue;
        const full = join(current, entry.name);
        const st = lstatSafe(full);
        if (!st) continue;
        if (st.isSymbolicLink()) {
          throw new RestoreInvariantError(`Symlink forbidden in media directory: ${full}`);
        }
        if (st.isDirectory()) {
          stack.push(full);
        } else if (st.isFile()) {
          hasDurableMedia = true;
          durableMediaCount++;
        } else {
          throw new RestoreInvariantError(`Unsupported file type in media directory: ${full}`);
        }
      }
    }
  }

  const db = await openMssqlDb(opts.dbConfig, { skipMigrations: true });
  try {
    const objRow = await db.queryOne<{
      migObj: number | null;
      restoreObj: number | null;
    }>(
      "SELECT OBJECT_ID(N'dbo.schema_migrations', N'U') AS migObj, OBJECT_ID(N'dbo.restore_state', N'U') AS restoreObj;",
    );
    if (!objRow || objRow.migObj == null) {
      return {
        state: "uninitialized",
        schemaVersion: null,
        generation: null,
        committedAt: null,
        pendingGeneration: null,
        pendingStartedAt: null,
        hasDurableMedia,
        durableMediaCount,
      };
    }

    const verRow = await db.queryOne<{ maxVersion: number | null }>(
      "SELECT MAX(version) AS maxVersion FROM dbo.schema_migrations;",
    );
    const restoreRow =
      objRow.restoreObj != null
        ? await db.queryOne<RestoreStateRow>(
            "SELECT generation, committed_at, pending_generation, pending_started_at FROM dbo.restore_state WHERE id = 1;",
          )
        : undefined;

    return {
      state: "initialized",
      schemaVersion: verRow?.maxVersion ?? null,
      generation: restoreRow?.generation ?? null,
      committedAt: restoreRow?.committed_at ?? null,
      pendingGeneration: restoreRow?.pending_generation ?? null,
      pendingStartedAt: restoreRow?.pending_started_at ?? null,
      hasDurableMedia,
      durableMediaCount,
    };
  } finally {
    await db.close();
  }
}

export async function exportDatabaseSnapshot(opts: {
  outputJson: string;
  dbConfig: DbConfig;
}): Promise<{ snapshot: DatabaseSnapshot; readyRelativePaths: string[] }> {
  validateDbConfig(opts.dbConfig);
  const cleanOut = assertSymlinkFreeAncestry(opts.outputJson, "outputJson", {
    expectedType: "file",
  });
  const parentDir = dirname(cleanOut);
  const parentStat = lstatSafe(parentDir);
  if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new RestoreInvariantError(
      `Snapshot output parent directory must be an existing non-symlink directory: ${parentDir}`,
    );
  }

  const db = await openMssqlDb(opts.dbConfig, { skipMigrations: true });
  try {
    const exported = await db.transaction((tx) => exportSnapshotInTx(tx));
    atomicWriteFile(cleanOut, JSON.stringify(exported.snapshot, null, 2));
    fsyncPath(parentDir);
    return exported;
  } finally {
    await db.close();
  }
}

export async function insertTableRows(
  tx: DbExecutor,
  table: AppTableName,
  rows: ReadonlyArray<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<void> {
  if (rows.length === 0) return;
  const cols = TABLE_COLUMNS[table];
  const maxParams = 1500;
  const chunkSize = Math.max(1, Math.floor(maxParams / cols.length));
  const colList = cols.join(", ");

  for (let i = 0; i < rows.length; i += chunkSize) {
    assertSignalOwned(signal);
    const chunk = rows.slice(i, i + chunkSize);
    const params: unknown[] = [];
    const tuples: string[] = [];
    for (const row of chunk) {
      const placeholders: string[] = [];
      for (const col of cols) {
        const val = row[col];
        placeholders.push(`@p${params.length}`);
        params.push(val === undefined ? null : val);
      }
      tuples.push(`(${placeholders.join(", ")})`);
    }
    const insertSql = `INSERT INTO dbo.${table} (${colList}) VALUES ${tuples.join(", ")};`;
    const sqlText =
      table === "task_events"
        ? `SET IDENTITY_INSERT dbo.task_events ON;\n${insertSql}\nSET IDENTITY_INSERT dbo.task_events OFF;`
        : insertSql;
    await tx.execute(sqlText, params, signal);
  }
}

function copyBundleMediaToStaging(bundleMedia: string, stagingMedia: string): void {
  assertNoSymlinksInside(bundleMedia, "BUNDLE/media");
  const copyRecursive = (srcDir: string, dstDir: string) => {
    const entries = readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".staging-") || entry.name === ".orphans") continue;
      const srcPath = join(srcDir, entry.name);
      const dstPath = join(dstDir, entry.name);
      const st = lstatSafe(srcPath);
      if (!st) continue;
      if (st.isSymbolicLink()) {
        throw new RestoreInvariantError(`Symlink forbidden in bundle media: ${srcPath}`);
      }
      if (st.isDirectory()) {
        mkdirSync(dstPath, { mode: st.mode & 0o777, recursive: false });
        copyRecursive(srcPath, dstPath);
        try {
          chmodSync(dstPath, st.mode & 0o777);
          utimesSync(dstPath, st.atime, st.mtime);
        } catch {
          // ignore metadata errors on dirs
        }
      } else if (st.isFile()) {
        copyFileSync(srcPath, dstPath, fsConstants.COPYFILE_EXCL);
        chmodSync(dstPath, st.mode & 0o777);
        utimesSync(dstPath, st.atime, st.mtime);
      } else {
        throw new RestoreInvariantError(`Unsupported file type in bundle media: ${srcPath}`);
      }
    }
  };
  copyRecursive(bundleMedia, stagingMedia);
  for (const subtree of READY_SUBTREES) {
    mkdirSync(join(stagingMedia, subtree), { recursive: true, mode: 0o700 });
  }
}

async function safeRemoveStaging(
  stagingPath: string,
  signal: AbortSignal,
  afterPartialHook?: () => void | Promise<void>,
): Promise<void> {
  if (!pathExistsLstat(stagingPath)) return;
  const stagingMedia = join(stagingPath, "media");
  if (pathExistsLstat(stagingMedia)) {
    assertSignalOwned(signal);
    rmSync(stagingMedia, { recursive: true, force: true });
    await afterPartialHook?.();
  }
  assertSignalOwned(signal);
  rmSync(stagingPath, { recursive: true, force: true });
}

function writeJournal(journalPath: string, journal: RestoreJournal): void {
  atomicWriteFile(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
  fsyncPath(dirname(journalPath));
}

function readAndValidateJournal(
  journalPath: string,
  canonicalData: string,
  dbCfg: DbConfig,
  expectedGeneration?: string,
): RestoreJournal {
  const st = lstatSafe(journalPath);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new RestoreInvariantError(
      `Journal file missing or not a regular non-symlink file: ${journalPath}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(journalPath, "utf8"));
  } catch (err) {
    throw new RestoreInvariantError(`Invalid journal JSON: ${(err as Error).message}`, {
      cause: err,
    });
  }
  if (!parsed || typeof parsed !== "object") {
    throw new RestoreInvariantError("Journal must be a JSON object");
  }
  const j = parsed as Record<string, unknown>;
  if (typeof j.generation !== "string" || !j.generation.trim()) {
    throw new RestoreInvariantError("Journal missing generation");
  }
  if (typeof j.phase !== "string" || !VALID_PHASES.has(j.phase as RestorePhase)) {
    throw new RestoreInvariantError(`Invalid journal phase: ${String(j.phase)}`);
  }
  if (typeof j.dataDir !== "string" || j.dataDir !== canonicalData) {
    throw new RestoreInvariantError(
      `Journal dataDir mismatch (expected ${canonicalData}, got ${String(j.dataDir)})`,
    );
  }
  if (
    j.targetServer !== dbCfg.server ||
    j.targetPort !== dbCfg.port ||
    j.targetDatabase !== dbCfg.database
  ) {
    throw new RestoreInvariantError(
      `Journal target database mismatch (expected ${dbCfg.server}:${dbCfg.port}/${dbCfg.database}, got ${String(j.targetServer)}:${String(j.targetPort)}/${String(j.targetDatabase)})`,
    );
  }
  if (typeof j.bundle !== "string" || !j.bundle) {
    throw new RestoreInvariantError("Journal missing bundle path");
  }
  if (typeof j.staging !== "string" || !j.staging) {
    throw new RestoreInvariantError("Journal missing staging path");
  }
  if (typeof j.archive !== "string" || !j.archive) {
    throw new RestoreInvariantError("Journal missing archive path");
  }
  if (typeof j.hadLiveMedia !== "boolean") {
    throw new RestoreInvariantError("Journal missing boolean hadLiveMedia");
  }
  if (expectedGeneration !== undefined && j.generation !== expectedGeneration) {
    throw new RestoreInvariantError(
      `Journal generation mismatch (expected ${expectedGeneration}, got ${j.generation})`,
    );
  }
  return j as unknown as RestoreJournal;
}

export async function restoreCoordinate(opts: {
  bundleDir: string;
  dataDir: string;
  backupDir?: string;
  dbConfig: DbConfig;
  hooks?: BackupCoordinatorHooks;
  installSignalHandlers?: boolean;
}): Promise<RestoreCoordinateResult> {
  validateDbConfig(opts.dbConfig);
  assertSymlinkFreeAncestry(opts.dataDir, "dataDir", { expectedType: "dir" });
  if (opts.backupDir !== undefined) {
    assertSymlinkFreeAncestry(opts.backupDir, "backupDir", { expectedType: "dir" });
  }

  const ownership = await acquireCoordinatorOwnership(opts.dataDir, opts.dbConfig);
  const DATA = ownership.dataDir;
  const journalPath = join(DATA, ".restore-in-progress");

  let db: Db | undefined;
  let journal: RestoreJournal | undefined;
  let stagingCreated = false;
  let archiveCreated = false;
  let caughtSignal: string | null = null;
  let restoreCompleted = false;

  const onSignal = (sig: NodeJS.Signals) => {
    caughtSignal = sig;
  };
  const installSignals = opts.installSignalHandlers !== false;
  if (installSignals) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    process.on("SIGHUP", onSignal);
  }

  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const generation = randomUUID();
  const suffix = randomBytes(4).toString("hex");
  const STAGING = join(DATA, `.restore-staging-${generation}`);
  const ARCHIVE = join(DATA, "restore-archives", `pre-restore-${stamp}-${suffix}`);

  try {
    await opts.hooks?.onOwnershipAcquired?.(ownership);
    assertSignalOwned(ownership.signal);

    if (pathExistsLstat(journalPath)) {
      throw new RestoreInvariantError(
        `Incomplete restore detected: ${journalPath} exists; run reconcile first`,
      );
    }

    const cleanBundleInput = assertSymlinkFreeAncestry(opts.bundleDir, "bundleDir", {
      mustExist: true,
      expectedType: "dir",
    });
    const BUNDLE = realpathSync(cleanBundleInput);

    // Validate paths BEFORE creating STAGING or ARCHIVE or touching protected dirs.
    validateCoordinatorPaths(DATA, STAGING, ARCHIVE, BUNDLE);

    const snapshotPath = join(BUNDLE, "db-snapshot.json");
    const snapshotStat = lstatSafe(snapshotPath);
    if (!snapshotStat || snapshotStat.isSymbolicLink() || !snapshotStat.isFile()) {
      throw new RestoreInvariantError(
        `Bundle db-snapshot.json must be a regular non-symlink file: ${snapshotPath}`,
      );
    }
    let parsedSnapshot: unknown;
    try {
      parsedSnapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
    } catch (err) {
      throw new RestoreInvariantError(
        `Bundle db-snapshot.json invalid JSON: ${(err as Error).message}`,
        { cause: err },
      );
    }
    const { snapshot, readyRelativePaths } = validateSnapshotData(parsedSnapshot);

    const bundleMedia = join(BUNDLE, "media");
    assertReadyMediaFilesPresent(bundleMedia, readyRelativePaths, "BUNDLE/media");

    const liveMedia = join(DATA, "media");
    const hadLiveMedia = pathExistsLstat(liveMedia);
    if (hadLiveMedia) {
      assertNoSymlinksInside(liveMedia, "DATA/media");
    }

    assertSignalOwned(ownership.signal);
    db = await openMssqlDb(opts.dbConfig, { skipMigrations: true });

    const objCheck = await db.queryOne<{ migObj: number | null; restoreObj: number | null }>(
      "SELECT OBJECT_ID(N'dbo.schema_migrations', N'U') AS migObj, OBJECT_ID(N'dbo.restore_state', N'U') AS restoreObj;",
      [],
      ownership.signal,
    );
    const wasInitialized = objCheck?.migObj != null;

    if (wasInitialized) {
      if (objCheck?.restoreObj == null) {
        throw new RestoreInvariantError("Target database missing dbo.restore_state");
      }
      const stateRow = await db.queryOne<RestoreStateRow>(
        "SELECT generation, committed_at, pending_generation, pending_started_at FROM dbo.restore_state WHERE id = 1;",
        [],
        ownership.signal,
      );
      if (!stateRow) {
        throw new RestoreInvariantError("dbo.restore_state row id=1 missing");
      }
      if (stateRow.pending_generation !== null) {
        throw new RestoreInvariantError(
          `Database restore fence active (pending_generation=${stateRow.pending_generation})`,
        );
      }
    }
    assertSignalOwned(ownership.signal);
    await runMigrations(db, { signal: ownership.signal });

    // Step 4: Stage media, create archive, conditionally export pre-restore snapshot.
    assertSignalOwned(ownership.signal);
    mkdirSync(STAGING, { mode: 0o700 });
    stagingCreated = true;
    const stagingMedia = join(STAGING, "media");
    mkdirSync(stagingMedia, { mode: 0o700 });
    copyBundleMediaToStaging(bundleMedia, stagingMedia);
    assertReadyMediaFilesPresent(stagingMedia, readyRelativePaths, "STAGING/media");
    fsyncPath(STAGING);
    await opts.hooks?.afterStagingMedia?.();

    assertSignalOwned(ownership.signal);
    mkdirSync(join(DATA, "restore-archives"), { recursive: true, mode: 0o700 });
    mkdirSync(ARCHIVE, { mode: 0o700 });
    archiveCreated = true;
    fsyncPath(ARCHIVE, join(DATA, "restore-archives"));

    if (wasInitialized) {
      assertSignalOwned(ownership.signal);
      const preRestore = await db.transaction((tx) => exportSnapshotInTx(tx), {
        signal: ownership.signal,
      });
      assertSignalOwned(ownership.signal);
      atomicWriteFile(
        join(ARCHIVE, "db-snapshot.json"),
        JSON.stringify(preRestore.snapshot, null, 2),
      );
      fsyncPath(ARCHIVE);
      await opts.hooks?.afterArchiveExport?.();
    }

    assertSignalOwned(ownership.signal);
    journal = {
      generation,
      phase: "preparing",
      dataDir: DATA,
      targetServer: db.target.server,
      targetPort: db.target.port,
      targetDatabase: db.target.database,
      bundle: BUNDLE,
      staging: STAGING,
      archive: ARCHIVE,
      hadLiveMedia,
    };
    writeJournal(journalPath, journal);
    await opts.hooks?.afterPreparingJournal?.();

    // Step 5: Set DB pending_generation, then transition journal to pre_commit.
    assertSignalOwned(ownership.signal);
    const setRes = await db.execute(
      "UPDATE dbo.restore_state SET pending_generation = @p0, pending_started_at = @p1 WHERE id = 1 AND pending_generation IS NULL;",
      [generation, now()],
      ownership.signal,
    );
    if (setRes.rowsAffected !== 1) {
      throw new RestoreInvariantError("Failed to acquire DB restore_state pending_generation fence");
    }
    await opts.hooks?.afterPendingGenerationSet?.();

    assertSignalOwned(ownership.signal);
    journal = { ...journal, phase: "pre_commit" };
    writeJournal(journalPath, journal);
    await opts.hooks?.afterPreCommitJournal?.();

    // Step 6: Under deferred catchable signals, swap media.
    if (caughtSignal) throw new RestoreSignalError(caughtSignal);
    if (hadLiveMedia) {
      assertSignalOwned(ownership.signal);
      renameSync(liveMedia, join(ARCHIVE, "media"));
      fsyncPath(ARCHIVE, DATA);
      await opts.hooks?.afterRenameLiveToArchive?.();
    }
    if (caughtSignal) throw new RestoreSignalError(caughtSignal);

    assertSignalOwned(ownership.signal);
    renameSync(stagingMedia, liveMedia);
    await opts.hooks?.afterRenameStagingToLive?.();
    if (hadLiveMedia) {
      fsyncPath(liveMedia, join(ARCHIVE, "media"), DATA, ARCHIVE, STAGING);
    } else {
      fsyncPath(liveMedia, DATA, ARCHIVE, STAGING);
    }
    await opts.hooks?.afterSwapFsync?.();

    if (caughtSignal) throw new RestoreSignalError(caughtSignal);

    // Step 7: SERIALIZABLE SQL restore transaction.
    assertSignalOwned(ownership.signal);
    await db.transaction(
      async (tx) => {
        const verRow = await tx.queryOne<{ maxVersion: number | null }>(
          "SELECT MAX(version) AS maxVersion FROM dbo.schema_migrations;",
        );
        if (typeof verRow?.maxVersion !== "number" || verRow.maxVersion < 4) {
          throw new RestoreInvariantError(
            `Target database schemaVersion must be >= 4 (got ${String(verRow?.maxVersion)})`,
          );
        }

        for (const table of [...APP_TABLES].reverse()) {
          assertSignalOwned(ownership.signal);
          await tx.execute(`DELETE FROM dbo.${table};`, [], ownership.signal);
        }
        for (const table of APP_TABLES) {
          assertSignalOwned(ownership.signal);
          await insertTableRows(tx, table, snapshot.tables[table], ownership.signal);
        }

        const genRes = await tx.execute(
          "UPDATE dbo.restore_state SET generation = @p0, committed_at = @p1, pending_generation = @p0 WHERE id = 1 AND pending_generation = @p0;",
          [generation, now()],
          ownership.signal,
        );
        if (genRes.rowsAffected !== 1) {
          throw new RestoreInvariantError("Failed to update dbo.restore_state generation inside commit tx");
        }
        await opts.hooks?.insideTxAfterDataWrite?.();
        if (caughtSignal) throw new RestoreSignalError(caughtSignal);
      },
      {
        signal: ownership.signal,
        beforeCommit: async () => {
          assertSignalOwned(ownership.signal);
          if (caughtSignal) throw new RestoreSignalError(caughtSignal);
          journal = { ...journal!, phase: "commit_dispatched" };
          writeJournal(journalPath, journal);
          await opts.hooks?.afterCommitDispatchedJournal?.();
        },
      },
    );

    // Step 8: COMMIT succeeded! Never roll back from here on.
    await opts.hooks?.afterCommitTx?.();
    if (caughtSignal) throw new RestoreSignalError(caughtSignal);

    assertSignalOwned(ownership.signal);
    journal = { ...journal, phase: "committed" };
    writeJournal(journalPath, journal);
    await opts.hooks?.afterCommittedJournal?.();
    if (caughtSignal) throw new RestoreSignalError(caughtSignal);

    assertSignalOwned(ownership.signal);
    const clearRes = await db.execute(
      "UPDATE dbo.restore_state SET pending_generation = NULL, pending_started_at = NULL WHERE id = 1 AND pending_generation = @p0 AND generation = @p0;",
      [generation],
      ownership.signal,
    );
    if (clearRes.rowsAffected !== 1) {
      throw new RestoreInvariantError("Failed to clear pending_generation after commit");
    }
    await opts.hooks?.afterFenceCleared?.();
    if (caughtSignal) throw new RestoreSignalError(caughtSignal);

    assertSignalOwned(ownership.signal);
    validateSafeStagingDisposable(DATA, STAGING, ARCHIVE, BUNDLE);
    await safeRemoveStaging(STAGING, ownership.signal, opts.hooks?.afterPartialStagingRemoval);
    assertSignalOwned(ownership.signal);
    unlinkSync(journalPath);
    fsyncPath(DATA);

    restoreCompleted = true;
    return {
      generation,
      bundle: BUNDLE,
      dataDir: DATA,
      archive: ARCHIVE,
      wasInitialized,
      hadLiveMedia,
    };
  } catch (err) {
    if (restoreCompleted) {
      throw err;
    }
    // If ownership was lost OR commit_dispatched / committed was already persisted, NEVER roll back or clear fences!
    if (
      err instanceof RuntimeLockError ||
      ownership.signal.aborted ||
      journal?.phase === "commit_dispatched" ||
      journal?.phase === "committed"
    ) {
      throw err;
    }

    // Step 9: Definitive pre-commit failure while ownership is still held.
    try {
      if (journal?.phase === "pre_commit") {
        // Pure read-only topology check BEFORE mutating journal or media!
        validateRollbackTopology(journal);
        assertSignalOwned(ownership.signal);
        journal = { ...journal, phase: "rolling_back" };
        writeJournal(journalPath, journal);
        await opts.hooks?.afterRollingBackJournal?.();

        await rollbackMediaIdempotently(journal, ownership.signal, opts.hooks);
        assertSignalOwned(ownership.signal);
        journal = { ...journal, phase: "rolled_back" };
        writeJournal(journalPath, journal);
        await opts.hooks?.afterRolledBackJournal?.();

        assertSignalOwned(ownership.signal);
        if (db) {
          const clearRes = await db.execute(
            "UPDATE dbo.restore_state SET pending_generation = NULL, pending_started_at = NULL WHERE id = 1 AND pending_generation = @p0 AND (generation IS NULL OR generation <> @p0);",
            [journal.generation],
            ownership.signal,
          );
          if (clearRes.rowsAffected !== 1) {
            throw new RestoreInvariantError("Failed to clear pending_generation during pre-commit rollback");
          }
        }

        assertSignalOwned(ownership.signal);
        validateSafeStagingDisposable(DATA, STAGING, ARCHIVE, journal.bundle);
        await safeRemoveStaging(STAGING, ownership.signal, opts.hooks?.afterPartialStagingRemoval);
        assertSignalOwned(ownership.signal);
        unlinkSync(journalPath);
        fsyncPath(DATA);
      } else if (journal?.phase === "preparing") {
        assertSignalOwned(ownership.signal);
        if (db) {
          const stateRow = await db.queryOne<RestoreStateRow>(
            "SELECT generation, pending_generation FROM dbo.restore_state WHERE id = 1;",
            [],
            ownership.signal,
          );
          if (
            stateRow &&
            stateRow.pending_generation === journal.generation &&
            (stateRow.generation === null || stateRow.generation !== journal.generation)
          ) {
            await db.execute(
              "UPDATE dbo.restore_state SET pending_generation = NULL, pending_started_at = NULL WHERE id = 1 AND pending_generation = @p0 AND (generation IS NULL OR generation <> @p0);",
              [journal.generation],
              ownership.signal,
            );
          }
        }
        assertSignalOwned(ownership.signal);
        validateSafeStagingDisposable(DATA, STAGING, ARCHIVE, journal.bundle);
        await safeRemoveStaging(STAGING, ownership.signal, opts.hooks?.afterPartialStagingRemoval);
        assertSignalOwned(ownership.signal);
        unlinkSync(journalPath);
        fsyncPath(DATA);
      } else if (stagingCreated && !journal) {
        assertSignalOwned(ownership.signal);
        validateSafeStagingDisposable(DATA, STAGING, ARCHIVE);
        await safeRemoveStaging(STAGING, ownership.signal);
        if (archiveCreated && pathExistsLstat(ARCHIVE)) {
          assertSignalOwned(ownership.signal);
          const archiveEntries = readdirSync(ARCHIVE);
          if (archiveEntries.length === 0) {
            assertSignalOwned(ownership.signal);
            rmSync(ARCHIVE, { recursive: true, force: true });
          }
        }
      }
    } catch (rollbackErr) {
      // Preserve primary failure or lock-loss failure; leave fences intact if rollback failed.
      if (rollbackErr instanceof RuntimeLockError || ownership.signal.aborted) {
        throw rollbackErr;
      }
      throw new RestoreInvariantError(
        `Pre-commit failure (${(err as Error).message}) and rollback failed (${(rollbackErr as Error).message})`,
        { cause: rollbackErr },
      );
    }

    throw err;
  } finally {
    if (installSignals) {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("SIGHUP", onSignal);
    }
    if (db) {
      await db.close().catch(() => {});
    }
    await ownership.release();
  }
}

export async function reconcileRestore(opts: {
  dataDir: string;
  dbConfig: DbConfig;
  generation?: string;
  hooks?: BackupCoordinatorHooks;
}): Promise<ReconcileResult> {
  try {
    validateDbConfig(opts.dbConfig);
  } catch (err) {
    return { status: "unresolved", reason: (err as Error).message };
  }

  let cleanDataInput: string;
  try {
    cleanDataInput = assertSymlinkFreeAncestry(opts.dataDir, "dataDir", {
      mustExist: true,
      expectedType: "dir",
    });
  } catch (err) {
    return { status: "unresolved", reason: (err as Error).message };
  }

  let ownership: CoordinatorOwnership;
  try {
    ownership = await acquireCoordinatorOwnership(cleanDataInput, opts.dbConfig);
  } catch (err) {
    return { status: "unresolved", reason: (err as Error).message };
  }

  const DATA = ownership.dataDir;
  const journalPath = join(DATA, ".restore-in-progress");
  let db: Db | undefined;

  try {
    await opts.hooks?.onOwnershipAcquired?.(ownership);
    assertSignalOwned(ownership.signal);
    const journal = readAndValidateJournal(
      journalPath,
      DATA,
      opts.dbConfig,
      opts.generation,
    );
    validateCoordinatorPaths(DATA, journal.staging, journal.archive, journal.bundle);

    assertSignalOwned(ownership.signal);
    db = await openMssqlDb(opts.dbConfig, { skipMigrations: true });

    const objCheck = await db.queryOne<{ migObj: number | null; restoreObj: number | null }>(
      "SELECT OBJECT_ID(N'dbo.schema_migrations', N'U') AS migObj, OBJECT_ID(N'dbo.restore_state', N'U') AS restoreObj;",
      [],
      ownership.signal,
    );
    if (!objCheck || objCheck.migObj == null || objCheck.restoreObj == null) {
      return {
        status: "unresolved",
        generation: journal.generation,
        reason: "Target database is uninitialized",
      };
    }

    // Phase 1: Inside SERIALIZABLE transaction. Never unlink journal or remove staging inside this tx!
    const outcome = await db.transaction<"committed" | "not_committed">(
      async (tx) => {
        await tx.execute("SET LOCK_TIMEOUT 2000;", [], ownership.signal);
        const dbState = await tx.queryOne<RestoreStateRow>(
          "SELECT generation, committed_at, pending_generation, pending_started_at FROM dbo.restore_state WITH (UPDLOCK, HOLDLOCK) WHERE id = 1;",
          [],
          ownership.signal,
        );
        if (!dbState) {
          throw new RestoreInvariantError("Missing dbo.restore_state row id=1");
        }
        if (
          dbState.pending_generation !== null &&
          dbState.pending_generation !== journal.generation
        ) {
          throw new RestoreInvariantError(
            `Database pending_generation (${dbState.pending_generation}) does not match journal generation (${journal.generation})`,
          );
        }

        const liveMedia = join(DATA, "media");
        const stagingMedia = join(journal.staging, "media");
        const archiveMedia = join(journal.archive, "media");

        if (journal.phase === "preparing") {
          if (dbState.generation === journal.generation) {
            throw new RestoreInvariantError(
              `Inconsistent preparing state: db.generation already equals ${journal.generation}`,
            );
          }
          if (journal.hadLiveMedia) {
            if (!isNonSymlinkDir(liveMedia)) {
              throw new RestoreInvariantError(
                `Preparing live DATA/media missing or invalid when hadLiveMedia=true: ${liveMedia}`,
              );
            }
            assertNoSymlinksInside(liveMedia, "DATA/media");
          } else if (pathExistsLstat(liveMedia)) {
            throw new RestoreInvariantError(
              `Preparing DATA/media unexpectedly present when hadLiveMedia=false: ${liveMedia}`,
            );
          }
          if (pathExistsLstat(archiveMedia)) {
            throw new RestoreInvariantError(
              `Preparing ARCHIVE/media unexpectedly present: ${archiveMedia}`,
            );
          }
          if (dbState.pending_generation === journal.generation) {
            if (!isNonSymlinkDir(stagingMedia)) {
              throw new RestoreInvariantError(
                `Preparing STAGING/media missing while pending_generation is set: ${stagingMedia}`,
              );
            }
            assertNoSymlinksInside(stagingMedia, "STAGING/media");
            await opts.hooks?.insideReconcileTxBeforeFenceClear?.();
            const res = await tx.execute(
              "UPDATE dbo.restore_state SET pending_generation = NULL, pending_started_at = NULL WHERE id = 1 AND pending_generation = @p0;",
              [journal.generation],
              ownership.signal,
            );
            if (res.rowsAffected !== 1) {
              throw new RestoreInvariantError("Failed to clear preparing pending_generation");
            }
          } else {
            validateSafeStagingDisposable(DATA, journal.staging, journal.archive, journal.bundle);
          }
          return "not_committed";
        }

        if (journal.phase === "committed") {
          if (dbState.generation !== journal.generation) {
            throw new RestoreInvariantError(
              `Committed journal mismatch: db.generation=${String(dbState.generation)} != ${journal.generation}`,
            );
          }
          await validateCommittedMedia(tx, journal);
          if (dbState.pending_generation === journal.generation) {
            await opts.hooks?.insideReconcileTxBeforeFenceClear?.();
            const res = await tx.execute(
              "UPDATE dbo.restore_state SET pending_generation = NULL, pending_started_at = NULL WHERE id = 1 AND pending_generation = @p0 AND generation = @p0;",
              [journal.generation],
              ownership.signal,
            );
            if (res.rowsAffected !== 1) {
              throw new RestoreInvariantError("Failed to clear committed pending_generation");
            }
          }
          return "committed";
        }

        if (journal.phase === "rolled_back") {
          if (dbState.generation === journal.generation) {
            throw new RestoreInvariantError(
              `Rolled_back journal mismatch: db.generation equals ${journal.generation}`,
            );
          }
          if (pathExistsLstat(archiveMedia)) {
            throw new RestoreInvariantError(
              `Rolled_back ARCHIVE/media unexpectedly present: ${archiveMedia}`,
            );
          }
          if (journal.hadLiveMedia) {
            if (!isNonSymlinkDir(liveMedia)) {
              throw new RestoreInvariantError(
                `Rolled_back DATA/media missing when hadLiveMedia=true: ${liveMedia}`,
              );
            }
            assertNoSymlinksInside(liveMedia, "DATA/media");
          } else if (pathExistsLstat(liveMedia)) {
            throw new RestoreInvariantError(
              `Rolled_back DATA/media unexpectedly present when hadLiveMedia=false: ${liveMedia}`,
            );
          }
          if (dbState.pending_generation === journal.generation) {
            if (!isNonSymlinkDir(stagingMedia)) {
              throw new RestoreInvariantError(
                `Rolled_back STAGING/media missing while pending_generation is set: ${stagingMedia}`,
              );
            }
            assertNoSymlinksInside(stagingMedia, "STAGING/media");
            await opts.hooks?.insideReconcileTxBeforeFenceClear?.();
            const res = await tx.execute(
              "UPDATE dbo.restore_state SET pending_generation = NULL, pending_started_at = NULL WHERE id = 1 AND pending_generation = @p0 AND (generation IS NULL OR generation <> @p0);",
              [journal.generation],
              ownership.signal,
            );
            if (res.rowsAffected !== 1) {
              throw new RestoreInvariantError("Failed to clear rolled_back pending_generation");
            }
          } else {
            validateSafeStagingDisposable(DATA, journal.staging, journal.archive, journal.bundle);
          }
          return "not_committed";
        }

        // Active recovery branches: pre_commit, commit_dispatched, rolling_back.
        if (dbState.pending_generation !== journal.generation) {
          throw new RestoreInvariantError(
            `Active recovery requires db.pending_generation=${journal.generation} (got ${String(dbState.pending_generation)})`,
          );
        }

        if (dbState.generation === journal.generation) {
          if (journal.phase === "rolling_back") {
            throw new RestoreInvariantError(
              `Disallowed state: journal.phase='rolling_back' while db.generation=${journal.generation}`,
            );
          }
          await validateCommittedMedia(tx, journal);
          assertSignalOwned(ownership.signal);
          writeJournal(journalPath, { ...journal, phase: "committed" });
          await opts.hooks?.afterReconcileCommittedJournal?.();
          await opts.hooks?.insideReconcileTxBeforeFenceClear?.();
          const res = await tx.execute(
            "UPDATE dbo.restore_state SET pending_generation = NULL, pending_started_at = NULL WHERE id = 1 AND pending_generation = @p0 AND generation = @p0;",
            [journal.generation],
            ownership.signal,
          );
          if (res.rowsAffected !== 1) {
            throw new RestoreInvariantError("Failed to clear pending_generation on commit recovery");
          }
          return "committed";
        }

        // Exclusively proven not committed: rollback.
        validateRollbackTopology(journal);
        assertSignalOwned(ownership.signal);
        const rollingBackJournal: RestoreJournal = { ...journal, phase: "rolling_back" };
        writeJournal(journalPath, rollingBackJournal);
        await opts.hooks?.afterReconcileRollingBackJournal?.();

        await rollbackMediaIdempotently(rollingBackJournal, ownership.signal, {
          afterRollbackRename1: opts.hooks?.afterReconcileRollbackRename1,
          afterRollbackRename2: opts.hooks?.afterReconcileRollbackRename2,
        });

        assertSignalOwned(ownership.signal);
        writeJournal(journalPath, { ...journal, phase: "rolled_back" });
        await opts.hooks?.afterReconcileRolledBackJournal?.();
        await opts.hooks?.insideReconcileTxBeforeFenceClear?.();

        const res = await tx.execute(
          "UPDATE dbo.restore_state SET pending_generation = NULL, pending_started_at = NULL WHERE id = 1 AND pending_generation = @p0 AND (generation IS NULL OR generation <> @p0);",
          [journal.generation],
          ownership.signal,
        );
        if (res.rowsAffected !== 1) {
          throw new RestoreInvariantError("Failed to clear pending_generation on rollback recovery");
        }
        return "not_committed";
      },
      {
        signal: ownership.signal,
        beforeCommit: opts.hooks?.afterReconcileTxBeforeCommit
          ? async () => {
              await opts.hooks!.afterReconcileTxBeforeCommit!();
            }
          : undefined,
      },
    );

    // Phase 2: Post-COMMIT Artifact Cleanup (runs ONLY after db.transaction resolved!).
    await opts.hooks?.afterReconcileTxCommit?.();
    assertSignalOwned(ownership.signal);
    validateSafeStagingDisposable(DATA, journal.staging, journal.archive, journal.bundle);
    await safeRemoveStaging(journal.staging, ownership.signal, opts.hooks?.afterPartialStagingRemoval);
    assertSignalOwned(ownership.signal);
    unlinkSync(journalPath);
    fsyncPath(DATA);

    return {
      status: outcome,
      generation: journal.generation,
    };
  } catch (err) {
    return {
      status: "unresolved",
      reason: (err as Error).message,
    };
  } finally {
    if (db) {
      await db.close().catch(() => {});
    }
    await ownership.release();
  }
}

function parseCliArgs(argv: string[]): {
  command: string | undefined;
  positionals: string[];
  flags: Record<string, string>;
} {
  const [command, ...rest] = argv;
  const positionals: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const next = rest[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new Error(`Missing value for flag ${arg}`);
        }
        flags[arg.slice(2)] = next;
        i++;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command, positionals, flags };
}

async function runCli(argv: string[]): Promise<void> {
  const env = loadDesktopRuntimeEnv(process.env);
  const { command, positionals, flags } = parseCliArgs(argv);
  const appCfg = loadAppConfig(env, flags["data-dir"] ? { dataDir: flags["data-dir"] } : {});

  switch (command) {
    case "status": {
      const result = await getBackupStatus({
        dataDir: flags["data-dir"] ?? appCfg.dataDir,
        dbConfig: appCfg.db,
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    }
    case "export": {
      const outputJson = positionals[0];
      if (!outputJson) {
        throw new Error("Usage: backup.ts export <outputJson>");
      }
      const { snapshot } = await exportDatabaseSnapshot({
        outputJson,
        dbConfig: appCfg.db,
      });
      process.stdout.write(
        `${JSON.stringify({ ok: true, schemaVersion: snapshot.schemaVersion, outputJson })}\n`,
      );
      return;
    }
    case "restore-coordinate": {
      const bundleDir = positionals[0];
      if (!bundleDir) {
        throw new Error(
          "Usage: backup.ts restore-coordinate <bundleDir> --data-dir <dir> [--backup-dir <dir>]",
        );
      }
      const result = await restoreCoordinate({
        bundleDir,
        dataDir: flags["data-dir"] ?? appCfg.dataDir,
        backupDir: flags["backup-dir"],
        dbConfig: appCfg.db,
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    }
    case "reconcile": {
      const result = await reconcileRestore({
        dataDir: flags["data-dir"] ?? appCfg.dataDir,
        dbConfig: appCfg.db,
        generation: flags["generation"],
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      if (result.status === "unresolved") {
        process.exitCode = 1;
      }
      return;
    }
    default:
      throw new Error(
        `Unknown command '${String(command)}'. Expected: status | export | restore-coordinate | reconcile`,
      );
  }
}

function isDirectEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  runCli(process.argv.slice(2)).catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Backup coordinator error: ${message}\n`);
    process.exitCode = 1;
  });
}
