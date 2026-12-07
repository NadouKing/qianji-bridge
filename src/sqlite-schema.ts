import type { Database } from "bun:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  uid TEXT NOT NULL UNIQUE,
  utoken TEXT NOT NULL,
  devid TEXT NOT NULL,
  login_identifier TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  user_json TEXT,
  user_refreshed_at_ms INTEGER,
  time_zone TEXT NOT NULL DEFAULT 'Asia/Shanghai'
);

CREATE TABLE IF NOT EXISTS pats (
  id INTEGER PRIMARY KEY,
  account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  remark TEXT NOT NULL,
  expires_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS pats_single_admin_idx
  ON pats(role) WHERE role = 'admin';

CREATE TABLE IF NOT EXISTS sync_state (
  account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  lasttimes_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS catalog_cache (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('books', 'assets', 'categories', 'tags', 'currencies')),
  scope TEXT NOT NULL,
  data_json TEXT NOT NULL,
  refreshed_at_ms INTEGER NOT NULL,
  PRIMARY KEY (account_id, kind, scope)
);

CREATE TABLE IF NOT EXISTS bills (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  bookid INTEGER NOT NULL,
  time INTEGER NOT NULL,
  type INTEGER NOT NULL,
  money REAL NOT NULL,
  cateid INTEGER NOT NULL,
  assetid INTEGER NOT NULL,
  remark TEXT NOT NULL,
  raw_json TEXT NOT NULL,
  PRIMARY KEY (account_id, id)
);

CREATE INDEX IF NOT EXISTS bills_query_idx
  ON bills(account_id, time DESC, id DESC);
`;

/** Existing databases must already have the current layout. Never rewrite an old database at startup. */
export function initializeSqliteSchema(db: Database): void {
  const definitions = new Map(db.query<{ name: string; sql: string }, []>(
    "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*'",
  ).all().map(({ name, sql }) => [name, sql]));
  if (definitions.size === 0) {
    db.transaction(() => db.exec(SCHEMA)).immediate();
    return;
  }

  const columns = (table: "accounts" | "pats" | "sync_state") => new Set(db.query<{ name: string }, []>(
    "PRAGMA table_info(" + table + ")",
  ).all().map(({ name }) => name));
  const accountColumns = columns("accounts");
  const syncColumns = columns("sync_state");
  if (!["accounts", "pats", "sync_state", "catalog_cache", "bills"].every(name => definitions.has(name)) ||
      !["login_identifier", "user_json", "user_refreshed_at_ms", "time_zone"].every(name => accountColumns.has(name)) ||
      !syncColumns.has("lasttimes_json") || syncColumns.has("bookid") || columns("pats").has("scopes") ||
      !definitions.get("catalog_cache")!.includes("'currencies'")) {
    throw new Error("Unsupported SQLite schema: migrate with the previous qianji-bridge release before upgrading");
  }
}
