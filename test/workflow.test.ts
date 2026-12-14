import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute } from "../src/cli.ts";
import { QianjiClient } from "../src/core/protocol.ts";
import { LedgerEngine } from "../src/ledger/engine.ts";
import { LedgerStore } from "../src/ledger/store.ts";
import { createMockUpstream } from "./mock-upstream.ts";

const time = Date.parse("2026-01-05T08:00:00+08:00") / 1000;
const sim = (currency = "CNY") => {
  const dir = mkdtempSync(join(tmpdir(), "statement-workflow-"));
  const file = join(dir, "demo.csv");
  writeFileSync(file, [
    "交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号",
    ...["2.01", "5.09", "1.02", "4.00", "7.00", "6.00", "9.00"].map((money, i) =>
      `2026-01-0${i === 6 ? 6 : 5} 08:0${i}:00,购物,${i === 3 ? "乙店" : "甲店"},${i === 1 ? "汽水" : "水"},支出,${money},${i === 4 ? "未知" : "卡A"},${i === 5 ? "交易关闭" : "交易成功"},o${i}`),
  ].join("\r\n"));
  const upstream = createMockUpstream();
  const db = join(dir, "cache.db");
  const connect = () => new LedgerEngine({
    store: new LedgerStore(db), client: new QianjiClient({ fetch: async (request, init) => {
      const response = await upstream.fetchImpl(request, init);
      if (new URL(String(request)).pathname !== "/asset/list") return response;
      const body = await response.json();
      for (const item of body.data.list) item.currency = currency;
      return Response.json(body);
    } }),
    credentials: () => ({ account: "tester", password: "fixture" }),
  });
  let engine = connect();
  engine.store.upsertBills([{ time: time + 86400, id: "71", type: 0, money: 4, remark: "乙店", bookid: "1", assetid: "102" }]);
  const args = ["reconcile", "--book", "1", "--file", file, "--account", "卡A=102", "--from", "2026-01-05", "--through", "2026-01-05"];
  const call = async (args: string[], input?: unknown) => JSON.parse(JSON.stringify(await execute(args, engine, async () => JSON.stringify(input))));
  return {
    call, args, upstream, engine,
    reconnect() { engine.store.close(); engine = connect(); },
    close() { engine.store.close(); rmSync(dir, { recursive: true, force: true }); },
  };
};

const entries = ["201", "202", "201"].map((categoryId, i) => ({ recordId: "alipay:o" + i, categoryId, remark: "甲店" }));

test("only the evidence window expands across midnight", async () => {
  const s = sim();
  try {
    const r = await s.call(s.args);
    assert.equal(r.matchedCount, 1);
    assert.equal(r.inRangeCount, 6);
    assert.equal(r.matched[0].billId, "71");
    assert.equal(r.unmatched.length, 3);
    assert.equal(r.needsReviewCount, 1);
    assert.equal(r.excludedCount, 1);
    assert.equal(r.reviewId, undefined);
    assert.deepEqual((await s.call(["review"])).saved, []);
  } finally { s.close(); }
});

test("classify before grouping, resume across processes, verify changes and skip repeat submission", async () => {
  const s = sim();
  try {
    const review = await s.call([...s.args, "--save"]);
    const plan = await s.call(["plan", review.reviewId], { entries });
    assert.equal(plan.groups.length, 2);
    assert.equal(plan.groups[0].bill.money, 3.03);
    assert.equal(plan.groups[0].bill.time, time + 120);
    assert.equal(plan.groups[1].bill.money, 5.09);
    assert.equal(plan.coverage.planned, 3);
    assert.equal(plan.coverage.pending, 1);
    assert.equal(plan.coverage.plannedMinor, 812);
    s.reconnect();
    assert.equal((await s.call(["review", plan.planId])).planId, plan.planId);
    await assert.rejects(s.call(["apply", plan.planId]), { code: "CONFIRM_REQUIRED" });
    assert.equal(s.upstream.getStats().syncCalls, 0);
    const result = await s.call(["apply", plan.planId, "--confirm"]);
    assert.equal(result.bills.length, 2);
    const verified = await s.call(["verify", plan.planId]);
    assert.equal(verified.verified, true);
    assert.equal(verified.complete, false);
    await s.call(["apply", plan.planId, "--confirm"]);
    assert.equal(s.upstream.getStats().syncCalls, 1);
    const billId = result.bills[0].id;
    const detail = await s.call(["bill", billId]);
    await s.call(["write", "update_bills"], {
      requestId: "correction", expectedBills: [{ billId, hash: detail.fingerprint }],
      updates: [{ billId, patch: { remark: "校正" } }],
    });
    const checked = await s.call(["verify", plan.planId]);
    assert.equal(checked.verified, false);
    assert.equal(checked.changes[0].billId, billId);
    assert.equal(checked.changes[0].actual.remark, "校正");
  } finally { s.close(); }
});

test("invalid, duplicate, matched, excluded and ambiguous inputs cannot become expenses", async () => {
  const s = sim();
  try {
    const r = await s.call([...s.args, "--save"]);
    const plan = (entries: unknown[]) => s.call(["plan", r.reviewId], { entries });
    for (const recordId of ["alipay:o3", "alipay:o4", "alipay:o5", "alipay:o6", "unknown"]) {
      await assert.rejects(plan([{ ...entries[0], recordId }]), { code: "NOT_ELIGIBLE" });
    }
    await assert.rejects(plan([entries[0], entries[0]]), { code: "NOT_ELIGIBLE" });
    await assert.rejects(plan([{ ...entries[0], money: 900 }]), { code: "INVALID_INPUT" });
    await assert.rejects(plan([{ ...entries[0], categoryId: "987" }]), { code: "INVALID_CATALOG" });
    const split = await plan([entries[0], { ...entries[2], split: "other" }]);
    assert.equal(split.groups.length, 2);
    assert.equal(s.upstream.getStats().syncCalls, 0);
  } finally { s.close(); }
});

test("a new matching bill after review invalidates the plan before dispatch", async () => {
  const s = sim();
  try {
    const review = await s.call([...s.args, "--save"]);
    const plan = await s.call(["plan", review.reviewId], { entries });
    await s.call(["write", "create_bills"], {
      requestId: "external", bills: [{ type: 0, bookId: "1", assetId: "102", categoryId: "201", money: 2.01, time, remark: "甲店" }],
    });
    await assert.rejects(s.call(["apply", plan.planId, "--confirm"]), { code: "REVIEW_STALE" });
    assert.equal(s.upstream.getStats().syncCalls, 1);
  } finally { s.close(); }
});

test("a receipt with the same request ID but a different purpose cannot verify a plan", async () => {
  const s = sim();
  try {
    const review = await s.call([...s.args, "--save"]);
    const p = await s.call(["plan", review.reviewId], { entries: entries.slice(0, 1) });
    const bills = [{ type: 0 as const, bookId: "1", assetId: "102", categoryId: "201", money: 99, time, remark: "different" }];
    await assert.rejects(s.call(["write", "create_bills"], { requestId: p.requestId, bills }), { code: "INVALID_INPUT" });
    // 模拟此前已有一张同名、不同用途的回执。
    await s.engine.createBills(bills, { requestId: p.requestId });
    await assert.rejects(s.call(["verify", p.planId]), { code: "REQUEST_ID_CONFLICT" });
  } finally { s.close(); }
});

test("duplicate source reservation rolls back the second receipt, even after a lost response", () => {
  const store = new LedgerStore(":memory:");
  try {
    assert.ok(store.claimReceipt("first", "create_bills", "a", 1, false, ["o1"]));
    store.finishReceipt("first", "uncertain", {}, 2);
    assert.throws(() => store.claimReceipt("second", "create_bills", "b", 3, false, ["o2", "o1"]),
      { code: "SOURCE_ALREADY_CLAIMED" });
    assert.equal(store.getReceipt("second"), null);
    assert.ok(store.claimReceipt("third", "create_bills", "c", 4, false, ["o2"]));
  } finally { store.close(); }
});

test("a CNY statement cannot be applied to a foreign currency asset", async () => {
  const s = sim("USD");
  try {
    const r = await s.call([...s.args, "--save"]);
    await assert.rejects(s.call(["plan", r.reviewId], { entries }), { code: "INVALID_CATALOG" });
    assert.equal(s.upstream.getStats().syncCalls, 0);
  } finally { s.close(); }
});

test("a competing bill after execution makes the review incomplete", async () => {
  const s = sim();
  try {
    const r = await s.call([...s.args, "--account", "未知=102", "--save"]);
    const p = await s.call(["plan", r.reviewId], { entries: [...entries, { ...entries[0], recordId: "alipay:o4" }] });
    await s.call(["apply", p.planId, "--confirm"]);
    assert.equal((await s.call(["verify", p.planId])).complete, true);
    await s.call(["write", "create_bills"], { requestId: "extra", bills: [p.groups[0].bill] });
    const check = await s.call(["verify", p.planId]);
    assert.equal(check.complete, false);
    assert.equal(check.rangeChanged, true);
  } finally { s.close(); }
});

test("a nonconsecutive total must be checked again after classification", async () => {
  const s = sim();
  try {
    s.engine.store.upsertBills([{ time, id: "72", type: 0, money: 3.03, remark: "其他", bookid: "1", assetid: "102" }]);
    const review = await s.call([...s.args, "--save"]);
    assert.equal(review.unmatchedCount, 3);
    await assert.rejects(s.call(["plan", review.reviewId], { entries }), { code: "POSSIBLE_DUPLICATE" });
    assert.equal(s.upstream.getStats().syncCalls, 0);
  } finally { s.close(); }
});

test("an empty plan can be checked without dispatching or hiding pending rows", async () => {
  const s = sim();
  try {
    const review = await s.call([...s.args, "--save"]);
    const plan = await s.call(["plan", review.reviewId], { entries: [] });
    const result = await s.call(["verify", plan.planId]);
    assert.equal(result.state, "noWrites");
    assert.equal(result.pending.length, 4);
    assert.equal(result.complete, false);
    await assert.rejects(s.call(["apply", plan.planId, "--confirm"]), { code: "EMPTY_PLAN" });
    assert.equal(s.upstream.getStats().syncCalls, 0);
  } finally { s.close(); }
});
