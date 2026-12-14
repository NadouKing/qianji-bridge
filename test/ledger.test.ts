import assert from "node:assert/strict";
import { test } from "bun:test";
import { QianjiClient } from "../src/core/protocol.ts";
import { LedgerEngine } from "../src/ledger/engine.ts";
import { LedgerStore } from "../src/ledger/store.ts";
import { createMockUpstream } from "./mock-upstream.ts";

const credentials = () => ({ account: "tester", password: "test-only" });

test("sync only publishes a complete page sequence and keeps the old cursor on failure", async () => {
  const store = new LedgerStore(":memory:");
  const mock = createMockUpstream();
  const requests: Array<[string | null, string | null]> = [];
  let stalled = true;
  const client = new QianjiClient({
    fetch: async (input, init) => {
      if (new URL(String(input)).pathname !== "/syncv2/pull") return mock.fetchImpl(input, init);
      const body = new URLSearchParams(String(init?.body));
      const offset = Number(body.get("pageoffset"));
      requests.push([body.get("pagesign"), body.get("lasttimes")]);
      const more = !offset || stalled;
      return Response.json({ ec: 200, data: {
        changes: [{ id: String(10 + offset), bookid: "1", type: 0, time: 1_700_000_000, money: 1 }],
        deletes: offset ? ["1"] : [], bookid: -1, pagesign: "next", pageoffset: 1,
        hasmore: more ? 1 : 0, lasttimes: { page: offset + 1 },
      } });
    },
  });
  try {
    const engine = new LedgerEngine({ store, client, credentials });
    store.applySyncBatch({ changes: [{ id: "1" }], deletes: [], lasttimes: { old: 1 }, syncedAt: 1 });
    await assert.rejects(engine.sync({ full: true }), { code: "SYNC_CURSOR_INVALID" });
    assert.ok(store.getBill("1"));
    assert.equal(store.getBill("10"), null);
    assert.deepEqual(store.getSyncState(), { lasttimes: { old: 1 }, syncedAt: 1 });
    assert.ok(requests.every(([, cursor]) => cursor === null));
    stalled = false;
    requests.length = 0;
    const result = await engine.sync();
    assert.deepEqual(requests, [["", '{"old":1}'], ["next", '{"old":1}']]);
    assert.equal(result.totalBills, 2);
    assert.equal(store.getBill("1"), null);
    assert.deepEqual(store.getSyncState()?.lasttimes, { page: 2 });
  } finally {
    store.close();
  }
});

test("ledger filters and totals use the complete snapshot before paging", async () => {
  const store = new LedgerStore(":memory:");
  const engine = new LedgerEngine({ store, credentials: () => null });
  try {
    const base = { bookid: "1", assetid: "2", time: 1_700_000_000, remark: "Sample", money: 1 };
    store.applySyncBatch({ changes: [
      { ...base, id: "1", type: 0, money: 1.1, extra: { transfee: -0.2, tags: ["t"] } },
      { ...base, id: "2", type: 1, money: 4 },
      { ...base, id: "3", type: 20, money: 0.1 },
      { ...base, id: "4", type: 5, extra: { flag: 1 } },
      { ...base, id: "5", type: 0, bookid: "2" },
    ], deletes: [], lasttimes: {}, syncedAt: 1 });
    const page = await engine.queryBills({ bookId: "1", sort: "moneyDesc", limit: 1, offset: 1 });
    assert.equal(page.totalCount, 4);
    assert.equal(page.hasMore, true);
    assert.equal(page.bills[0]?.id, "1");
    assert.deepEqual(page.summary, { income: 4, expense: 1, net: 3 });
    const matched = await engine.matchingBills({ assetId: "2", remarkKeyword: "sample", tagIds: ["t"], minMoney: 1.3 });
    assert.deepEqual(matched.map(b => b.id), ["1"]);
    const { results } = await engine.getBills(["1", "99"]);
    assert.equal(results[0]?.fingerprint, (await engine.getBill("1")).fingerprint);
    assert.deepEqual(results[1], { billId: "99", bill: null, fingerprint: null });
    await assert.rejects(engine.getBill("99"), { code: "BILL_NOT_FOUND" });
    await assert.rejects(engine.matchingBills({ startTime: 2, endTime: 1 }), { code: "INVALID_DATE" });
  } finally {
    store.close();
  }
});
