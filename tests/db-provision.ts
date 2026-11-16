import { randomBytes } from "node:crypto";
import sql from "mssql";
import { config, validateDbConfig, type DbConfig } from "../server/config.js";

const TEST_DB_NAME_RE = /^cadence_test_[a-z0-9_-]{8,64}$/;

export interface ProvisionedTestDb {
  database: string;
  dbConfig: DbConfig;
  adminDbConfig: DbConfig;
  cleanup: () => Promise<void>;
}

export function validateTestDbName(name: string): string {
  if (!TEST_DB_NAME_RE.test(name)) {
    throw new Error(
      `Test database name '${name}' must match ${TEST_DB_NAME_RE.source}`,
    );
  }
  return name;
}

export function generateTestDbName(prefix = "cadence_test_"): string {
  if (!prefix.startsWith("cadence_test_")) {
    throw new Error("Test database prefix must start with 'cadence_test_'");
  }
  const suffix = `${Date.now().toString(36)}_${randomBytes(6).toString("hex")}`;
  return validateTestDbName(`${prefix}${suffix}`);
}

export function loadTestDbConfigs(
  env: NodeJS.ProcessEnv = process.env,
): { app: DbConfig; admin: DbConfig } {
  const baseApp = config(
    { ...env, HOME: "/nonexistent", XDG_CONFIG_HOME: "/nonexistent" },
    { dataDir: "/tmp/cadence-test", python: "/usr/bin/python3", tz: "UTC" },
  ).db;

  validateDbConfig(baseApp);
  if (!baseApp.password.trim()) {
    throw new Error(
      "CADENCE_DB_PASSWORD must be set (e.g., via /home/omar/.config/cadence/mssql-test.env) to run live SQL Server tests",
    );
  }

  const rawAdminUser = env.CADENCE_TEST_DB_ADMIN_USER;
  const adminUser = rawAdminUser?.trim() ? rawAdminUser.trim() : baseApp.user;
  const adminPassword = rawAdminUser?.trim()
    ? (env.CADENCE_TEST_DB_ADMIN_PASSWORD ?? "")
    : baseApp.password;

  const admin: DbConfig = {
    ...baseApp,
    database: "master",
    user: adminUser,
    password: adminPassword,
  };
  validateDbConfig(admin);
  if (!admin.password.trim()) {
    throw new Error(
      "CADENCE_TEST_DB_ADMIN_PASSWORD must be non-empty when CADENCE_TEST_DB_ADMIN_USER is set",
    );
  }

  return { app: baseApp, admin };
}

function escapeBracketIdentifier(identifier: string): string {
  return `[${identifier.replace(/\]/g, "]]")}]`;
}

async function openAdminPool(adminCfg: DbConfig): Promise<sql.ConnectionPool> {
  const pool = new sql.ConnectionPool({
    server: adminCfg.server,
    port: adminCfg.port,
    database: "master",
    user: adminCfg.user,
    password: adminCfg.password,
    connectionTimeout: adminCfg.connectionTimeoutMs,
    requestTimeout: adminCfg.requestTimeoutMs,
    options: {
      encrypt: adminCfg.encrypt,
      trustServerCertificate: adminCfg.trustServerCertificate,
      appName: "cadence-test-provision",
    },
  });
  pool.on("error", () => {});
  await pool.connect();
  return pool;
}

export async function dropTestDatabase(
  database: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const safeDb = validateTestDbName(database);
  const { admin } = loadTestDbConfigs(env);
  const pool = await openAdminPool(admin);
  try {
    const quotedDb = escapeBracketIdentifier(safeDb);
    const req = pool.request();
    req.input("p0", sql.NVarChar(128), safeDb);
    await req.batch(`
USE [master];
IF DB_ID(@p0) IS NOT NULL
BEGIN
  ALTER DATABASE ${quotedDb} SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
  DROP DATABASE ${quotedDb};
END
`);
  } finally {
    await pool.close().catch(() => {});
  }
}

export async function provisionTestDatabase(
  options?: { database?: string; env?: NodeJS.ProcessEnv },
): Promise<ProvisionedTestDb> {
  const env = options?.env ?? process.env;
  const database = options?.database
    ? validateTestDbName(options.database)
    : generateTestDbName();
  const { app, admin } = loadTestDbConfigs(env);
  const quotedDb = escapeBracketIdentifier(database);

  const pool = await openAdminPool(admin);
  let createdDb = false;
  try {
    await pool.request().batch(`CREATE DATABASE ${quotedDb};`);
    createdDb = true;

    if (app.user.toLowerCase() !== admin.user.toLowerCase()) {
      const quotedUser = escapeBracketIdentifier(app.user);
      const grantReq = pool.request();
      grantReq.input("p0", sql.NVarChar(128), app.user);
      await grantReq.batch(`
USE ${quotedDb};
IF DATABASE_PRINCIPAL_ID(@p0) IS NULL
  CREATE USER ${quotedUser} FOR LOGIN ${quotedUser};
ALTER ROLE [db_owner] ADD MEMBER ${quotedUser};
`);
    }
  } catch (err) {
    await pool.close().catch(() => {});
    if (createdDb) {
      await dropTestDatabase(database, env).catch(() => {});
    }
    throw err;
  }
  await pool.close();

  const dbConfig: DbConfig = { ...app, database };
  const adminDbConfig: DbConfig = { ...admin, database };
  let cleaned = false;

  return {
    database,
    dbConfig,
    adminDbConfig,
    async cleanup(): Promise<void> {
      if (cleaned) return;
      cleaned = true;
      await dropTestDatabase(database, env);
    },
  };
}
