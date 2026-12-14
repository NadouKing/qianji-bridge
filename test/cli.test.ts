import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LedgerStore } from "../src/ledger/store.ts";

test("reconcile includes the oldest matching bill beyond the interactive page limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-reconcile-"));
  try {
    const db = join(dir, "ledger.db");
    const file = join(dir, "fixture.csv");
    writeFileSync(file, [
      "交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号",
      "2026-01-05 10:00:00,超市,甲店,面包,支出,8.00,卡A,交易成功,o1",
    ].join("\r\n"));
    const store = new LedgerStore(db);
    const time = Date.parse("2026-01-05T10:00:00+08:00") / 1000;
    store.upsertBills(Array.from({ length: 2001 }, (_, i) => ({
      id: String(i+1), time: time+i, bookid: "1", type: 0, assetid: "102",
      money: i ? 20 : 8, remark: i ? "丙店" : "甲店",
    })));
    store.close();
    const proc = Bun.spawnSync([process.execPath, "-e", `
      import { runCli } from "./src/cli.ts";
      import { createMockUpstream } from "./test/mock-upstream.ts";
      globalThis.fetch = createMockUpstream().fetchImpl;
      await runCli(["reconcile", "--file", process.env.CSV, "--book", "1", "--account", "卡A=102",
        "--from", "2026-01-05", "--through", "2026-01-05"]);
    `], { env: { ...process.env, QIANJI_DB_PATH: db, CSV: file, QIANJI_ACCOUNT: "test", QIANJI_PASSWORD: "test" } });
    assert.equal(proc.exitCode, 0, proc.stderr.toString());
    assert.equal(JSON.parse(proc.stdout.toString()).matched[0]?.billId, "1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

test("a second CLI process cannot sync while a writer owns the database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-lock-"));
  const db = join(dir, "ledger.db");
  const owner = new LedgerStore(db);
  try {
    const check = () => {
      const proc = Bun.spawnSync([process.execPath, "-e", `
        import { LedgerStore } from "./src/ledger/store.ts";
        const other = new LedgerStore(process.env.TEST_DB);
        try { await other.exclusive(async () => console.log("ok")); }
        catch (e) { console.log(e.code); }
        finally { other.close(); }
      `], { env: { ...process.env, TEST_DB: db } });
      assert.equal(proc.exitCode, 0, proc.stderr.toString());
      return proc.stdout.toString().trim();
    };
    await owner.exclusive(async () => assert.equal(check(), "LEDGER_BUSY"));
    assert.equal(check(), "ok");
  } finally {
    owner.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

test("CLI waits for piped input and reports invalid writes with nonzero exit status", () => {
  const proc = Bun.spawnSync([process.execPath, "src/cli.ts", "write", "create_bills"], {
    stdin: Buffer.from("{}\n"),
    env: { ...process.env, QIANJI_DB_PATH: ":memory:", QIANJI_ACCOUNT: "", QIANJI_PASSWORD: "" },
  });
  assert.equal(proc.exitCode, 1);
  assert.equal(JSON.parse(proc.stderr.toString()).error.code, "INVALID_INPUT");
  assert.equal(proc.stdout.length, 0);
}, 20000);
