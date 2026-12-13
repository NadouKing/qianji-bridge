import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";

export interface StoredSession {
  uid: string;
  utoken: string;
  devid: string;
  baseCurrency: string;
  userJson: string;
  updatedAt: number;
}

export interface BillRow {
  id: string;
  bookid: string;
  time: number;
  createtime: number;
  type: number;
  money: number;
  cateid: string;
  assetid: string;
  fromid: string;
  targetid: string;
  remark: string;
  rawJson: string;
}

export type ReceiptState = "pending" | "confirmed" | "uncertain" | "awaitingConfirmation";

export interface OperationReceipt {
  requestId: string;
  tool: string;
  argsHash: string;
  state: ReceiptState;
  resultJson: string | null;
  errorJson: string | null;
  updatedAt: number;
}

export interface CatalogEntry {
  kind: string;
  scope: string;
  data: Record<string, unknown>[];
  updatedAt: number;
}

/** 单用户本地 SQLite 存储：管理登录态、同步游标、账单缓存、目录快照与幂等回执。 */
export class LedgerStore {
  private readonly db: Database;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        uid TEXT NOT NULL,
        utoken TEXT NOT NULL,
        devid TEXT NOT NULL,
        base_currency TEXT NOT NULL DEFAULT 'CNY',
        user_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sync_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        lasttimes_json TEXT NOT NULL,
        synced_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS catalog (
        kind TEXT NOT NULL,
        scope TEXT NOT NULL,
        data_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (kind, scope)
      );
      CREATE TABLE IF NOT EXISTS bills (
        id TEXT PRIMARY KEY,
        bookid TEXT NOT NULL,
        time INTEGER NOT NULL,
        createtime INTEGER NOT NULL,
        type INTEGER NOT NULL,
        money REAL NOT NULL,
        cateid TEXT NOT NULL,
        assetid TEXT NOT NULL,
        fromid TEXT NOT NULL,
        targetid TEXT NOT NULL,
        remark TEXT NOT NULL,
        raw_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bills_book_time ON bills (bookid, time DESC);
      CREATE TABLE IF NOT EXISTS receipts (
        request_id TEXT PRIMARY KEY,
        tool TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        state TEXT NOT NULL,
        result_json TEXT,
        error_json TEXT,
        updated_at INTEGER NOT NULL
      );
    `);
    if (path !== ":memory:") {
      try { chmodSync(path, 0o600); } catch { /* 兼容不支持 chmod 的文件系统 */ }
    }
  }

  close(): void {
    this.db.close();
  }

  getSession(): StoredSession | null {
    const row = this.db.query<{
      uid: string; utoken: string; devid: string; base_currency: string; user_json: string; updated_at: number;
    }, []>("SELECT uid, utoken, devid, base_currency, user_json, updated_at FROM session WHERE id = 1").get();
    if (!row) return null;
    return {
      uid: row.uid,
      utoken: row.utoken,
      devid: row.devid,
      baseCurrency: row.base_currency,
      userJson: row.user_json,
      updatedAt: row.updated_at,
    };
  }

  saveSession(session: StoredSession): void {
    this.db.query(`
      INSERT INTO session (id, uid, utoken, devid, base_currency, user_json, updated_at)
      VALUES (1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        uid = excluded.uid,
        utoken = excluded.utoken,
        devid = excluded.devid,
        base_currency = excluded.base_currency,
        user_json = excluded.user_json,
        updated_at = excluded.updated_at
    `).run(session.uid, session.utoken, session.devid, session.baseCurrency, session.userJson, session.updatedAt);
  }

  clearBillsAndSync(): void {
    this.db.transaction(() => {
      this.db.exec("DELETE FROM bills; DELETE FROM sync_state; DELETE FROM catalog;");
    })();
  }

  getSyncState(): { lasttimes: unknown; syncedAt: number } | null {
    const row = this.db.query<{ lasttimes_json: string; synced_at: number }, []>(
      "SELECT lasttimes_json, synced_at FROM sync_state WHERE id = 1",
    ).get();
    if (!row) return null;
    return { lasttimes: JSON.parse(row.lasttimes_json), syncedAt: row.synced_at };
  }

  applySyncBatch(batch: {
    changes: Record<string, unknown>[];
    deletes: string[];
    lasttimes: unknown;
    syncedAt: number;
    replaceAll?: boolean;
  }): void {
    const upsert = this.db.query(`
      INSERT INTO bills (id, bookid, time, createtime, type, money, cateid, assetid, fromid, targetid, remark, raw_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        bookid = excluded.bookid,
        time = excluded.time,
        createtime = excluded.createtime,
        type = excluded.type,
        money = excluded.money,
        cateid = excluded.cateid,
        assetid = excluded.assetid,
        fromid = excluded.fromid,
        targetid = excluded.targetid,
        remark = excluded.remark,
        raw_json = excluded.raw_json
    `);
    const del = this.db.query("DELETE FROM bills WHERE id = ?");
    const saveCursor = this.db.query(`
      INSERT INTO sync_state (id, lasttimes_json, synced_at) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET lasttimes_json = excluded.lasttimes_json, synced_at = excluded.synced_at
    `);
    this.db.transaction(() => {
      if (batch.replaceAll) this.db.exec("DELETE FROM bills");
      for (const bill of batch.changes) {
        upsert.run(
          String(bill.id),
          String(bill.bookid ?? "-1"),
          Number(bill.time ?? 0),
          Number(bill.createtime ?? 0),
          Number(bill.type ?? 0),
          Number(bill.money ?? 0),
          String(bill.cateid ?? "-1"),
          String(bill.assetid ?? "-1"),
          String(bill.fromid ?? "-1"),
          String(bill.targetid ?? "-1"),
          String(bill.remark ?? ""),
          JSON.stringify(bill),
        );
      }
      for (const id of batch.deletes) del.run(id);
      saveCursor.run(JSON.stringify(batch.lasttimes), batch.syncedAt);
    })();
  }

  upsertBills(bills: Record<string, unknown>[]): void {
    if (bills.length === 0) return;
    const upsert = this.db.query(`
      INSERT INTO bills (id, bookid, time, createtime, type, money, cateid, assetid, fromid, targetid, remark, raw_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        bookid = excluded.bookid, time = excluded.time, createtime = excluded.createtime,
        type = excluded.type, money = excluded.money, cateid = excluded.cateid,
        assetid = excluded.assetid, fromid = excluded.fromid, targetid = excluded.targetid,
        remark = excluded.remark, raw_json = excluded.raw_json
    `);
    this.db.transaction(() => {
      for (const bill of bills) {
        upsert.run(
          String(bill.id), String(bill.bookid ?? "-1"), Number(bill.time ?? 0),
          Number(bill.createtime ?? 0), Number(bill.type ?? 0), Number(bill.money ?? 0),
          String(bill.cateid ?? "-1"), String(bill.assetid ?? "-1"),
          String(bill.fromid ?? "-1"), String(bill.targetid ?? "-1"),
          String(bill.remark ?? ""), JSON.stringify(bill),
        );
      }
    })();
  }

  getBill(id: string): BillRow | null {
    const row = this.db.query<{
      id: string; bookid: string; time: number; createtime: number; type: number;
      money: number; cateid: string; assetid: string; fromid: string; targetid: string;
      remark: string; raw_json: string;
    }, [string]>("SELECT * FROM bills WHERE id = ?").get(id);
    return row ? toBillRow(row) : null;
  }

  listAllBills(): BillRow[] {
    const rows = this.db.query<{
      id: string; bookid: string; time: number; createtime: number; type: number;
      money: number; cateid: string; assetid: string; fromid: string; targetid: string;
      remark: string; raw_json: string;
    }, []>("SELECT * FROM bills ORDER BY time DESC, id DESC").all();
    return rows.map(toBillRow);
  }

  countBills(): number {
    return this.db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM bills").get()?.count ?? 0;
  }

  getCatalog(kind: string, scope = ""): CatalogEntry | null {
    const row = this.db.query<{ data_json: string; updated_at: number }, [string, string]>(
      "SELECT data_json, updated_at FROM catalog WHERE kind = ? AND scope = ?",
    ).get(kind, scope);
    if (!row) return null;
    return { kind, scope, data: JSON.parse(row.data_json), updatedAt: row.updated_at };
  }

  setCatalog(kind: string, scope: string, data: Record<string, unknown>[], updatedAt: number): void {
    this.db.query(`
      INSERT INTO catalog (kind, scope, data_json, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(kind, scope) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at
    `).run(kind, scope, JSON.stringify(data), updatedAt);
  }

  invalidateCatalog(kind?: string): void {
    if (kind) this.db.query("DELETE FROM catalog WHERE kind = ?").run(kind);
    else this.db.exec("DELETE FROM catalog");
  }

  getReceipt(requestId: string): OperationReceipt | null {
    const row = this.db.query<{
      request_id: string; tool: string; args_hash: string; state: ReceiptState;
      result_json: string | null; error_json: string | null; updated_at: number;
    }, [string]>("SELECT * FROM receipts WHERE request_id = ?").get(requestId);
    if (!row) return null;
    return {
      requestId: row.request_id,
      tool: row.tool,
      argsHash: row.args_hash,
      state: row.state,
      resultJson: row.result_json,
      errorJson: row.error_json,
      updatedAt: row.updated_at,
    };
  }

  saveReceipt(receipt: OperationReceipt): void {
    this.db.query(`
      INSERT INTO receipts (request_id, tool, args_hash, state, result_json, error_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(request_id) DO UPDATE SET
        state = excluded.state,
        result_json = excluded.result_json,
        error_json = excluded.error_json,
        updated_at = excluded.updated_at
    `).run(
      receipt.requestId, receipt.tool, receipt.argsHash, receipt.state,
      receipt.resultJson, receipt.errorJson, receipt.updatedAt,
    );
  }
}

function toBillRow(row: {
  id: string; bookid: string; time: number; createtime: number; type: number;
  money: number; cateid: string; assetid: string; fromid: string; targetid: string;
  remark: string; raw_json: string;
}): BillRow {
  return {
    id: row.id,
    bookid: row.bookid,
    time: row.time,
    createtime: row.createtime,
    type: row.type,
    money: row.money,
    cateid: row.cateid,
    assetid: row.assetid,
    fromid: row.fromid,
    targetid: row.targetid,
    remark: row.remark,
    rawJson: row.raw_json,
  };
}
