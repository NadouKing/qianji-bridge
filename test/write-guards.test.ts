import assert from "node:assert/strict";
import { test } from "bun:test";
import { QianjiClient } from "../src/core/protocol.ts";
import { LedgerEngine } from "../src/ledger/engine.ts";
import { LedgerStore } from "../src/ledger/store.ts";
import { createMockUpstream } from "./mock-upstream.ts";

const expense = { type: 0 as const, money: 10, categoryId: "201", remark: "before" };

function pullPage(changes: Record<string, unknown>[] = [], deletes: string[] = []) {
  return Response.json({ ec: 200, data: { changes, deletes, bookid: -1,
    pageoffset: 0, pagesign: "", hasmore: 0, lasttimes: {} } });
}

function fixture(intercept?: (path: string, upstream: ReturnType<typeof createMockUpstream>) => Response | undefined) {
  const upstream = createMockUpstream();
  const client = new QianjiClient({
    fetch: (input, init) => {
      const response = intercept?.(new URL(String(input)).pathname, upstream);
      return response ? Promise.resolve(response) : upstream.fetchImpl(input, init);
    },
  });
  const engine = new LedgerEngine({
    store: new LedgerStore(":memory:"), client,
    credentials: () => ({ account: "tester", password: "test-only" }),
  });
  return { engine, upstream };
}

test("a request ID dispatches once across concurrent calls, conflicts and replays", async () => {
  for (const parallelism of [2, 5, 16]) {
    const { engine, upstream } = fixture();
    const opts = { requestId: "parallel" };
    const create = () => engine.createBills([expense], opts);
    const results = await Promise.allSettled(Array.from({ length: parallelism }, create));
    assert.equal(upstream.getStats().syncCalls, 1);
    assert.equal(upstream.getStats().billCount, 1);
    assert.ok(results.some((r) => r.status === "fulfilled"));
    assert.equal((await create()).replayed, true);
    await assert.rejects(engine.createBills([{ ...expense, money: 11 }], opts), { code: "REQUEST_ID_CONFLICT" });
    engine.store.close();
  }
});

test("a token expiring on readback retries only the read", async () => {
  let expired = false;
  const { engine, upstream } = fixture((path, mock) => {
    if (!expired && path === "/syncv2/pull" && mock.getStats().syncCalls === 1) {
      expired = true;
      mock.expireToken();
    }
    return undefined;
  });
  await engine.createBills([expense], { requestId: "expired" });
  assert.equal(upstream.getStats().loginCount, 2);
  assert.equal(upstream.getStats().syncCalls, 1);
  assert.equal(engine.getOperationStatus("expired").state, "confirmed");
  engine.store.close();
});

test("no changed field can be confirmed from stale cache or replayed when uncertain", async () => {
  for (const patch of [{ remark: "after" }, { money: 8 }, { discount: 1 }, { categoryId: "202" },
    { assetId: "101" }, { time: 1700000000 }, { reimbursable: true }, { excludeFromBudget: true }]) {
    const { engine, upstream } = fixture((path, mock) => {
      if (path === "/syncv2/pull" && mock.getStats().syncCalls === 2) return pullPage();
      return undefined;
    });
    const { bills } = await engine.createBills([expense], { requestId: "initial" });
    const billId = bills[0]!.id;
    const { fingerprint: hash } = await engine.getBill(billId);
    const update = () => engine.updateBills([{ billId, patch }], {
      requestId: "edit", expectedBills: [{ billId, hash }],
    });
    await assert.rejects(update(), { code: "WRITE_CONFIRMATION_FAILED" });
    assert.equal(engine.getOperationStatus("edit").state, "uncertain");
    await assert.rejects(update(), { code: "OPERATION_UNCERTAIN" });
    assert.equal(upstream.getStats().syncCalls, 2);
    engine.store.close();
  }
});

test("reimbursement can resume the same ID only with consent and cannot confirm missing relationships", async () => {
  let upgraded = false;
  let attempts = 0;
  const { engine } = fixture((path) => {
    if (path === "/baoxiao/baoxiao") {
      attempts++;
      return upgraded ? Response.json({ ec: 200, data: { bills: [] } })
        : Response.json({ ec: 400, em: "报销需要升级" });
    }
    if (path === "/baoxiao/upgradev2") {
      upgraded = true;
      return Response.json({ ec: 200, data: 1 });
    }
    return undefined;
  });
  const { bills } = await engine.createBills([{ ...expense, reimbursable: true }], { requestId: "source" });
  const input = { sourceBillIds: [bills[0]!.id], money: 8 };
  const opts = { requestId: "reimburse" };
  await assert.rejects(engine.reimburseBills(input, opts), { code: "QIANJI_REIMBURSEMENT_UPGRADE_REQUIRED" });
  assert.equal(engine.getOperationStatus(opts.requestId).state, "awaitingConfirmation");
  await assert.rejects(engine.reimburseBills(input, opts), { code: "QIANJI_REIMBURSEMENT_UPGRADE_REQUIRED" });
  assert.equal(attempts, 1);
  const confirmed = { ...input, confirmReimbursementUpgrade: true };
  await assert.rejects(engine.reimburseBills({ ...confirmed, money: 7 }, opts), { code: "REQUEST_ID_CONFLICT" });
  await assert.rejects(engine.reimburseBills(confirmed, opts), { code: "WRITE_CONFIRMATION_FAILED" });
  assert.equal(upgraded, true);
  assert.equal(engine.getOperationStatus(opts.requestId).state, "uncertain");
  engine.store.close();
});

test("refund updates must be visible on pull even when the endpoint reports success", async () => {
  let suppress = false;
  const { engine } = fixture((path) => {
    if (suppress && path === "/syncv2/pull") return pullPage();
    return undefined;
  });
  const { bills } = await engine.createBills([expense], { requestId: "original" });
  const refund = await engine.createRefund({ sourceBillId: bills[0]!.id, money: 2 }, { requestId: "refund" });
  suppress = true;
  await assert.rejects(engine.updateRefund(refund.bill.id, { money: 3 }, { requestId: "edit-refund" }),
    { code: "WRITE_CONFIRMATION_FAILED" });
  assert.equal(engine.getOperationStatus("edit-refund").state, "uncertain");
  engine.store.close();
});

test("re-authentication cannot redirect a write into a different account", async () => {
  let anotherAccount = false;
  const { engine, upstream } = fixture((path) => {
    if (anotherAccount && path === "/account/login") {
      return Response.json({ ec: 200, data: { token: "tok-2", user: { id: 99002 }, books: [] } });
    }
    return undefined;
  });
  await engine.sync();
  const uid = engine.store.getSession()!.uid;
  anotherAccount = true;
  upstream.expireToken();
  await assert.rejects(engine.createBills([expense], { requestId: "different-account" }), { code: "ACCOUNT_CHANGED" });
  assert.equal(engine.store.getSession()!.uid, uid);
  assert.equal(upstream.getStats().syncCalls, 0);
  engine.store.close();
});

test("one malformed sync batch cannot replace old bills or advance its cursor", () => {
  const store = new LedgerStore(":memory:");
  store.applySyncBatch({ changes: [{ id: "1" }], deletes: [], lasttimes: { page: 1 }, syncedAt: 1 });
  assert.throws(() => store.applySyncBatch({
    changes: [{ id: "2" }, { id: "3", invalid: 1n }], deletes: [], replaceAll: true,
    lasttimes: { page: 2 }, syncedAt: 2,
  }), TypeError);
  assert.equal(store.getBill("1")?.id, "1");
  assert.equal(store.countBills(), 1);
  assert.equal(store.getSyncState()?.syncedAt, 1);
  store.close();
});

test("each new reimbursement row must equal the linked allocations", async () => {
  for (const [actual, overrides] of [
    [8, {}], [7, {}], [8, { assetid: "101" }], [8, { time: 1700000001 }],
    [8, { remark: "different" }], [8, { extra: { bxsid: "1", tags: ["other"] } }],
  ] as const) {
    let sourceId = "";
    let reimbursed = false;
    const { engine } = fixture((path) => {
      if (path === "/baoxiao/baoxiao") {
        reimbursed = true;
        return Response.json({ ec: 200, data: { bills: [] } });
      }
      if (reimbursed && path === "/syncv2/pull") {
        const base = { bookid: "1", time: 1700000000 };
        return pullPage([
          { ...base, id: sourceId, type: 5, money: 10, extra: { bxs: { "99": 8 } } },
          { ...base, id: "99", type: 15, money: actual, assetid: "102", remark: "match",
            extra: { bxsid: sourceId, tags: ["item"] }, ...overrides },
        ]);
      }
      return undefined;
    });
    const source = await engine.createBills([{ ...expense, reimbursable: true }], { requestId: "source" });
    sourceId = source.bills[0]!.id;
    const result = engine.reimburseBills({ sourceBillIds: [sourceId], money: 8, assetId: "102",
      time: 1700000000, remark: "match", tagIds: ["item"] }, { requestId: "claim" });
    if (actual === 8 && !Object.keys(overrides).length) assert.equal((await result).bills.length, 2);
    else await assert.rejects(result, { code: "WRITE_CONFIRMATION_FAILED" });
    engine.store.close();
  }
});

test("cascade deletion requires fingerprints of related records too", async () => {
  const { engine, upstream } = fixture();
  const { bills } = await engine.createBills([expense], { requestId: "source" });
  const billId = bills[0]!.id;
  await engine.createRefund({ sourceBillId: billId, money: 2 }, { requestId: "refund" });
  const { fingerprint: hash } = await engine.getBill(billId);
  await assert.rejects(engine.deleteBills([{ billId, cascadeRelatedBills: true }], {
    requestId: "cascade", expectedBills: [{ billId, hash }],
  }), { code: "INVALID_FINGERPRINT" });
  assert.equal(upstream.getStats().billCount, 2);
  engine.store.close();
});

test("deleting a refund cannot be confirmed with a dangling link on the source bill", async () => {
  for (const generic of [true, false]) {
    const { engine } = fixture();
    const { bills } = await engine.createBills([expense], { requestId: "source" });
    const sourceBillId = bills[0]!.id;
    const { bill } = await engine.createRefund({ sourceBillId, money: 2 }, { requestId: "refund" });
    const { fingerprint: hash } = await engine.getBill(bill.id);
    const opts = { requestId: "delete", expectedBills: [{ billId: bill.id, hash }] };
    const result = generic ? engine.deleteBills([{ billId: bill.id }], opts) : engine.deleteRefund(bill.id, opts);
    await assert.rejects(result, { code: "WRITE_CONFIRMATION_FAILED" });
    assert.equal(engine.getOperationStatus("delete").state, "uncertain");
    engine.store.close();
  }
});

test("different IDs cannot apply competing patches against the same snapshot", async () => {
  const { engine, upstream } = fixture();
  const { bills } = await engine.createBills([expense], { requestId: "source" });
  const billId = bills[0]!.id;
  const { fingerprint: hash } = await engine.getBill(billId);
  const results = await Promise.allSettled([{ remark: "changed" }, { money: 99 }].map((patch, i) =>
    engine.updateBills([{ billId, patch }], { requestId: "edit-" + i, expectedBills: [{ billId, hash }] })));
  assert.equal(upstream.getStats().syncCalls, 2);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.ok(results.some(r => r.status === "rejected" && r.reason.code === "LEDGER_BUSY"));
  engine.store.close();
});

test("v2 reimbursement child bills (type 21) are accepted on readback and checked on deletion", async () => {
  let sourceId = "";
  let phase: "initial" | "reimbursed" | "dangling" | "clean" = "initial";
  const { engine } = fixture((path) => {
    if (path === "/baoxiao/baoxiao") {
      phase = "reimbursed";
      return Response.json({ ec: 200, data: { bills: [] } });
    }
    if (path === "/bill/syncall" && phase === "reimbursed") {
      phase = "dangling";
      return Response.json({ ec: 200, data: { sync_result: { bill: { new_ids: [], update_ids: [], del_ids: ["21001"], conf_ids: [], has_failed: false } } } });
    }
    if (path === "/bill/syncall" && phase === "dangling") {
      phase = "clean";
      return Response.json({ ec: 200, data: { sync_result: { bill: { new_ids: [], update_ids: [], del_ids: ["21001"], conf_ids: [], has_failed: false } } } });
    }
    if (path === "/syncv2/pull" && phase !== "initial") {
      const base = { bookid: "1", time: 1700000000 };
      if (phase === "reimbursed") {
        return pullPage([
          { ...base, id: sourceId, type: 5, money: 10, extra: { bxs: { "21001": 8 } } },
          { ...base, id: "21001", type: 21, money: 8, assetid: "102", remark: "v2报销", extra: { bxsid: sourceId, tags: [] } },
        ]);
      }
      if (phase === "dangling") {
        return pullPage([{ ...base, id: sourceId, type: 5, money: 10, extra: { bxs: { "21001": 8 } } }], ["21001"]);
      }
      return pullPage([{ ...base, id: sourceId, type: 5, money: 10, extra: { bxs: {} } }], ["21001"]);
    }
    return undefined;
  });
  const source = await engine.createBills([{ ...expense, reimbursable: true }], { requestId: "src-21" });
  sourceId = source.bills[0]!.id;
  const reimbursed = await engine.reimburseBills(
    { sourceBillIds: [sourceId], money: 8, assetId: "102", time: 1700000000, remark: "v2报销" },
    { requestId: "reimb-21" },
  );
  assert.equal(reimbursed.bills.length, 2);
  assert.equal(reimbursed.bills[1]!.type, 21);

  const { fingerprint: childHash } = await engine.getBill("21001");
  // 若删除后源账单仍残留 bxs 指向 21001，应拒绝确认
  await assert.rejects(
    engine.deleteReimbursement("21001", { requestId: "del-dangling-21", expectedBills: [{ billId: "21001", hash: childHash }] }),
    { code: "WRITE_CONFIRMATION_FAILED" },
  );
  engine.store.close();
});
