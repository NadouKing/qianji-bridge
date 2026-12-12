import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test as bunTest } from "bun:test";
import { Database } from "bun:sqlite";
import { applyWritePlan, checkWriteScope, main } from "../src/reconcile-cli.ts";
import { fingerprint } from "../src/fingerprint.ts";
import { privatePath, writePrivateJson } from "../src/private-files.ts";
import {
  executeJournal, OperationFailure, planSchema, proposeMatches, rulesSchema,
  type SourceRecord, type LedgerBill,
} from "../src/reconciliation.ts";
import test from "./context.ts";

const source = (id: string, amountMinor: number, patch: Partial<SourceRecord> = {}): SourceRecord => ({
  id, source: "alipay", sourceRow: 1, orderId: id, time: 1700000000,
  merchant: "Fixture收款公司", item: "Fixture商品", direction: "支出", amountMinor, currency: "CNY",
  paymentMethod: "Fixture银行卡", status: "交易成功", kind: "其他", note: "", ...patch,
});
const ledger = (id: string, money: number, patch: Partial<LedgerBill> = {}): LedgerBill => ({
  id, bookId: "1", time: 1700000000, type: 0, money, discount: 0, assetId: "11", remark: "Fixture商店", ...patch,
});
const rules = rulesSchema.parse({ accounts: [{ contains: "Fixture银行卡", assetId: "11" }],
  aliases: [{ source: "Fixture收款公司", target: "Fixture商店" }] });
const plan = planSchema.parse({ version: 1, batchId: "fixture-batch", accountUid: "fixture-uid", bookIds: ["1"],
  operations: [{ id: "one", tool: "create_bills", arguments: { bills: [{ bookId: "1", money: 3 }] } },
    { id: "two", tool: "create_transfer", arguments: { bookId: "1", money: 4 } }] });
async function directory(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), "bridge-reconcile-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("matching keeps same-amount name conflicts as candidates and never assigns writes", () => {
  const report = proposeMatches([source("a", 300)], [ledger("101", 3, { remark: "不同用途" })], rules);
  assert.equal(report.rows[0]!.status, "candidate");
  assert.deepEqual(report.rows[0]!.candidates[0]!.evidence, ["account", "amount", "date-window"]);
  assert.equal("operations" in report, false);
  assert.throws(() => proposeMatches([source("a", 1), source("a", 2)], [], rules), /Duplicate/);
});

test("matching uses net debit, exposes combined candidates and rejects ambiguous accounts and currencies", () => {
  const records = [source("a", 300), source("b", 400, { source: "wechat", time: 1700000100 })];
  const report = proposeMatches(records, [ledger("101", 3.5, { discount: 0.5 }), ledger("102", 7)], rules);
  assert.equal(report.rows[0]!.candidates[0]!.billId, "101");
  assert.deepEqual(report.aggregates[0]!.sourceIds, ["a", "b"]);
  const ambiguous = rulesSchema.parse({ ...rules, accounts: [...rules.accounts, { contains: "银行卡", assetId: "12" }] });
  assert.equal(proposeMatches(records, [ledger("102", 7)], ambiguous).rows[0]!.assetId, null);
  assert.equal(proposeMatches([source("a", 300)], [ledger("101", 3, { currencyConversion: {} })], rules).rows[0]!.candidates.length, 0);
  assert.equal(proposeMatches([source("a", 300, { status: "交易关闭" })], [], rules).rows[0]!.status, "excluded");
  assert.equal(proposeMatches([source("a", 300, { kind: "退款", direction: "不计收支", status: "退款成功" })], [], rules).rows[0]!.status, "needs_review");
});

test("same-key candidate buckets preserve tie order and contiguous payments", () => {
  const records = [source("first", 300), source("second", 300, { time: 1700000001 })];
  const bills = [ledger("103", 3), ledger("101", 3), ledger("102", 6)];
  const report = proposeMatches(records, bills, rules);
  assert.deepEqual(report.rows.map(row => row.candidates.map(candidate => candidate.billId)),
    [["103", "101"], ["103", "101"]]);
  assert.deepEqual(report.aggregates.map(row => [row.billId, row.sourceIds]), [["102", ["first", "second"]]]);
});

test("receipt fingerprints keep their persisted format", () => {
  const expected = "a7fc02e7580cd5d6deb0f32f191bdaa5018d7014cdb1af1e2d157acbc1388f8f";
  assert.equal(fingerprint({ z: [null, true, "fixture"], a: { y: undefined, b: "test", a: 0 } }), expected);
  assert.equal(fingerprint({ a: { a: 0, b: "test", y: undefined }, z: [null, true, "fixture"] }), expected);
  assert.equal(fingerprint(plan), "fd3abcde0cd9cc36f060c18ea004420e3c24ff2fb15c673b6d7b405958f412eb");
});

test("private outputs reject nested and aliased paths inside a Git worktree", async t => {
  const dir = await directory(t);
  const checkout = join(dir, "checkout");
  const alias = join(dir, "alias");
  await mkdir(checkout);
  await writeFile(join(checkout, ".git"), "gitdir: fixture");
  await symlink(checkout, alias, "junction");
  await assert.rejects(privatePath(join(checkout, "new", "report.json")), /outside every Git/);
  await assert.rejects(writePrivateJson(join(alias, "new", "report.json"), {}), /outside every Git/);
});

test("private outputs require explicit replacement and preserve the existing file otherwise", async t => {
  const dir = await directory(t);
  const path = join(dir, "report.json");
  await writePrivateJson(path, { version: 1 });
  await assert.rejects(writePrivateJson(path, { version: 2 }), { code: "EEXIST" });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { version: 1 });
  await writePrivateJson(path, { version: 2 }, true);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { version: 2 });
});

test("journal resumes confirmed operations but stops on partial or uncertain results without replay", async t => {
  const dir = await directory(t), path = join(dir, "journal.json");
  let calls = 0;
  await assert.rejects(executeJournal(plan, path, async () => {
    if (++calls === 2) throw new OperationFailure({ code: "WRITE_PARTIAL", completed: [1], unconfirmed: [2] });
    return { bills: [{ id: "101" }] };
  }), /uncertain/);
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(saved.operations.map((x: { status: string }) => x.status), ["confirmed", "uncertain"]);
  assert.deepEqual(saved.operations[1].failure.completed, [1]);
  await assert.rejects(executeJournal(plan, path, async () => { calls++; return {}; }), /uncertain/);
  assert.equal(calls, 2);
});

test("CLI rejects old services, supports local receipts when explicitly unconfigured and stops on uncertain writes", async t => {
  const dir = await directory(t);
  const applied: Record<string, unknown>[] = [];
  let configured = false;
  let dispatchedId: unknown;
  const call = async (tool: string, args: Record<string, unknown>) => {
    if (tool === "get_user_info") return { user: { id: plan.accountUid } };
    if (tool === "refresh_cache") return {};
    if (tool === "get_operation_status") {
      if (!configured) throw new OperationFailure({ isError: true, content: [{ type: "text", text: '{"error":{"code":"OPERATIONS_NOT_CONFIGURED"}}' }] });
      return { operation: { requestId: args.requestId, state: args.requestId === dispatchedId ? "uncertain" : "notFound" } };
    }
    applied.push(args);
    if (configured) {
      dispatchedId = args.requestId;
      throw new Error("No response");
    }
    return { bills: [] };
  };
  const local = join(dir, "local.json");
  await assert.rejects(applyWritePlan(plan, local, call, false), /get_operation_status is required/);
  assert.equal(applied.length, 0);
  assert.equal((await applyWritePlan(plan, local, call, true)).confirmed, 2);
  assert.deepEqual(applied, plan.operations.map(operation => operation.arguments));

  configured = true;
  const current = join(dir, "current.json");
  await assert.rejects(applyWritePlan(plan, current, call, true), /stopped without retry/);
  await assert.rejects(applyWritePlan(plan, current, call, true), /uncertain result/);
  assert.equal(applied.length, 3);
});

test("journal rejects changed plans and overlapping runners; successful reruns perform zero calls", async t => {
  const dir = await directory(t), path = join(dir, "journal.json");
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let calls = 0;
  const first = executeJournal(plan, path, async () => { calls++; entered(); await blocked; return {}; });
  await started;
  await assert.rejects(executeJournal(plan, path, async () => ({})), /EEXIST/);
  release(); await first;
  await executeJournal(plan, path, async () => { calls++; return {}; });
  assert.equal(calls, 2);
  await assert.rejects(executeJournal({ ...plan, batchId: "changed" }, path, async () => ({})), /does not match/);
});

test("apply defaults to validation without connecting or writing; preflight rejects wrong account/book", async t => {
  const dir = await directory(t), path = join(dir, "plan.json");
  await writeFile(path, JSON.stringify(plan));
  await main(["apply", "--plan", path]);
  await assert.rejects(checkWriteScope(plan, async () => ({ user: { id: "other" } })), /another account/);
  const other = { ...plan, operations: [{ ...plan.operations[0]!, arguments: { bills: [{ bookId: "2", money: 3 }] } }] };
  await assert.rejects(checkWriteScope(other, async () => ({ user: { id: "fixture-uid" } })), /another book/);
  const missingBook = { ...plan, operations: [{ ...plan.operations[0]!, arguments: { bills: [{ money: 3 }] } }] };
  await assert.rejects(checkWriteScope(missingBook, async () => ({ user: { id: "fixture-uid" } })), /explicit allowed/);
});

test("durable receipt takes precedence over a stale or missing JSON mirror", async t => {
  const dir = await directory(t), path = join(dir, "journal.json");
  let calls = 0;
  await executeJournal(plan, path, async () => {
    const db = new Database(path + ".sqlite", { readonly: true });
    try {
      const saved = db.query<{ payload: string }, []>("SELECT payload FROM receipt WHERE id = 1").get();
      assert.equal(JSON.parse(saved!.payload).operations.at(-1).status, "pending");
    } finally { db.close(); }
    calls++; return {};
  });
  await writeFile(path, JSON.stringify({ version: 1, hash: fingerprint(plan), batchId: plan.batchId, operations: [] }));
  await executeJournal(plan, path, async () => { calls++; return {}; });
  await rm(path);
  await executeJournal(plan, path, async () => { calls++; return {}; });
  assert.equal(calls, 2);
  assert.equal(JSON.parse(await readFile(path, "utf8")).operations.length, 2);
});

test("a JSON-only mirror cannot authorize resumed operations", async t => {
  const dir = await directory(t), path = join(dir, "journal.json");
  const mirror = JSON.stringify({ version: 1, hash: fingerprint(plan), batchId: plan.batchId,
    operations: [{ id: "one", status: "confirmed" }] });
  await writeFile(path, mirror);
  let calls = 0;
  await assert.rejects(executeJournal(plan, path, async () => { calls++; return {}; }), /receipt database is missing/);
  assert.equal(calls, 0);
  assert.equal(await readFile(path, "utf8"), mirror);
});

test("journal resume validates only unfinished work under its lock", async t => {
  const dir = await directory(t), path = join(dir, "journal.json");
  const before = ledger("101", 3);
  const update = planSchema.parse({ ...plan,
    expectedBills: [{ billId: "101", hash: fingerprint(before) }],
    operations: [{ id: "edit", tool: "update_bills", arguments: { updates: [{ billId: "101", patch: { remark: "reviewed" } }] } }, plan.operations[1]],
  });
  const receipt = new Database(path + ".sqlite");
  try {
    receipt.exec("CREATE TABLE receipt (id INTEGER PRIMARY KEY CHECK (id = 1), payload TEXT NOT NULL)");
    receipt.query("INSERT INTO receipt VALUES (1, ?)").run(JSON.stringify({
      version: 1, hash: fingerprint(update), batchId: update.batchId, operations: [{ id: "edit", status: "confirmed" }],
    }));
  } finally { receipt.close(); }
  const reads: string[] = [], writes: string[] = [];
  const call = async (name: string) => {
    reads.push(name);
    if (name === "get_bills") throw new Error("Completed bill must not be checked against its old fingerprint");
    return name === "get_user_info" ? { user: { id: update.accountUid } } : {};
  };
  await executeJournal(update, path, async tool => { writes.push(tool); return {}; }, async remaining => {
    await assert.rejects(executeJournal(update, path, async () => ({})), /EEXIST/);
    await checkWriteScope(remaining, call);
  });
  assert.deepEqual(writes, ["create_transfer"]);
  reads.length = 0;
  await executeJournal(update, path, async () => { throw new Error("Must not replay"); }, remaining => checkWriteScope(remaining, call));
  assert.deepEqual(reads, ["get_user_info"]);
});

test("write preflight rejects source changes after review and accepts unchanged fingerprints", async () => {
  const before = ledger("101", 3);
  const update = planSchema.parse({ ...plan,
    expectedBills: [{ billId: "101", hash: fingerprint(before) }],
    operations: [{ id: "edit", tool: "update_bills", arguments: { updates: [{ billId: "101", patch: { remark: "reviewed" } }] } }],
  });
  const call = async (name: string) => name === "get_user_info" ? { user: { id: plan.accountUid } } :
    name === "get_bills" ? { results: [{ billId: "101", bill: before }] } : {};
  await checkWriteScope(update, call);
  await assert.rejects(checkWriteScope(update, async name => name === "get_bills" ?
    { results: [{ billId: "101", bill: { ...before, remark: "changed elsewhere" } }] } : call(name)), /changed/);
  await assert.rejects(checkWriteScope({ ...update, expectedBills: [] }, call), /fingerprint/);
});

test("CLI match follows snapshot range and writes private candidates without changing sources", async t => {
  const dir = await directory(t);
  const imports = { version: 1, source: "alipay", records: [source("within", 300), source("outside", 400, { time: 1600000000 })] };
  await writeFile(join(dir, "import.json"), JSON.stringify(imports));
  await writeFile(join(dir, "rules.json"), JSON.stringify(rules));
  await writeFile(join(dir, "snapshot.json"), JSON.stringify({
    version: 1, accountUid: "fixture-uid", bookId: "1", fetchedAt: "2024-01-01T00:00:00Z",
    range: { startTime: 1700000000, endTime: 1700000200 }, bills: [ledger("101", 3)],
  }));
  await main(["match", "--input", join(dir, "import.json"), "--snapshot", join(dir, "snapshot.json"),
    "--rules", join(dir, "rules.json"), "--output", join(dir, "report.json")]);
  const report = JSON.parse(await readFile(join(dir, "report.json"), "utf8"));
  assert.equal(report.rows.length, 1);
  assert.equal(report.outsideScope, 1);
  assert.equal(report.rows[0].status, "candidate");
  assert.deepEqual(JSON.parse(await readFile(join(dir, "import.json"), "utf8")), imports);
});

test("CLI import validates --password-env before invoking Python", async t => {
  const dir = await directory(t);
  const zipPath = join(dir, "alipay.zip");
  await writeFile(zipPath, "placeholder");
  await assert.rejects(
    main(["import", zipPath, "--output", join(dir, "out1.json"), "--password-env", "1INVALID"]),
    /Invalid environment variable name/,
  );
  delete process.env.TEST_MISSING_ZIP_PWD;
  await assert.rejects(
    main(["import", zipPath, "--output", join(dir, "out2.json"), "--password-env", "TEST_MISSING_ZIP_PWD"]),
    /not set/,
  );
});

const pythonExecutable = process.env.BILL_PYTHON ?? Bun.which("python3") ?? Bun.which("python");
const billReaderScript = fileURLToPath(new URL("../scripts/read-bill.py", import.meta.url));
bunTest.skipIf(!pythonExecutable || !existsSync(billReaderScript))(
  "CLI import supports .zip exports with local Python reader",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "bridge-reconcile-zip-test-"));
    try {
      const zipPath = join(dir, "alipay.zip");
      const outPath = join(dir, "imported.json");
      const csvBody = "导出说明\n交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号\n2024-01-02 08:00:00,其他,Fixture公司,测试商品,支出,3.21,Fixture银行卡,交易成功,zip-order-1\n";
      const makeZip = Bun.spawnSync([
        pythonExecutable!, "-c",
        "import sys, zipfile; z=zipfile.ZipFile(sys.argv[1],'w'); z.writestr('alipay_record.csv', sys.argv[2].encode('gb18030')); z.close()",
        zipPath, csvBody,
      ]);
      assert.equal(makeZip.exitCode, 0);
      await main(["import", zipPath, "--output", outPath]);
      const parsed = JSON.parse(await readFile(outPath, "utf8"));
      assert.equal(parsed.source, "alipay");
      assert.equal(parsed.records.length, 1);
      assert.equal(parsed.records[0].amountMinor, 321);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
