import assert from "node:assert/strict";
import { test } from "bun:test";
import sharp from "sharp";
import { execute } from "../src/cli.ts";
import { QianjiClient } from "../src/core/protocol.ts";
import { LedgerEngine } from "../src/ledger/engine.ts";
import { LedgerStore } from "../src/ledger/store.ts";
import { schema } from "../src/writes.ts";
import { createMockUpstream } from "./mock-upstream.ts";

test("each write has discoverable input fields and requires a nonempty request ID", () => {
  const names = schema();
  assert.ok(Array.isArray(names));
  assert.equal(names.length, 13);
  for (const op of names) {
    const spec = schema(op);
    assert.ok(!Array.isArray(spec) && spec.required?.includes("requestId"));
  }
  assert.throws(() => schema("__proto__"), { code: "INVALID_OPERATION" });
});

test("desktop CLI lifecycle with in-memory upstream", async () => {
  const upstream = createMockUpstream();
  const store = new LedgerStore(":memory:");
  const engine = new LedgerEngine({
    store, client: new QianjiClient({ fetch: upstream.fetchImpl }),
    credentials: () => ({ account: "tester", password: "test-only" }),
  });
  const write = (name: string, data: object) => execute(["write", name], engine, async () => JSON.stringify(data));
  const locks = async (...ids: string[]) => {
    const detail = await execute(["bill", ...ids, "--refresh"], engine);
    if ("fingerprint" in detail) return [{ billId: ids[0], hash: detail.fingerprint }];
    assert.ok("results" in detail);
    return detail.results.map(({ billId, fingerprint }) => {
      assert.ok(fingerprint);
      return { billId, hash: fingerprint };
    });
  };
  try {
    const ctx = await execute(["context", "--balances"], engine);
    assert.ok("books" in ctx && ctx.books.length === 1);
    upstream.expireToken();
    await execute(["sync"], engine);
    assert.equal(upstream.getStats().loginCount, 2);

    const expense = { bookId: "1", type: 0, money: 9.4, categoryId: "201", assetId: "102", remark: "测试超市", time: 1765400000 };
    const create = { requestId: "create", bills: [expense] };
    for (const invalid of [{ bills: [expense] }, { ...create, requestId: " " }, { ...create, bills: [{ ...expense, typo: 1 }] }]) {
      await assert.rejects(write("create_bills", invalid), { code: "INVALID_INPUT" });
    }
    assert.equal(upstream.getStats().syncCalls, 0);
    const created = await write("create_bills", create);
    assert.ok("bills" in created);
    const billId = created.bills[0]!.id;
    const replay = await write("create_bills", create);
    assert.ok("replayed" in replay && replay.replayed);
    assert.equal(upstream.getStats().syncCalls, 1);
    await assert.rejects(write("create_bills", { ...create, bills: [{ ...expense, money: 99 }] }), { code: "REQUEST_ID_CONFLICT" });

    const updates = [{ billId, patch: { categoryId: "202" } }];
    const edit = { requestId: "edit", updates, expectedBills: await locks(billId) };
    await assert.rejects(write("update_bills", { ...edit, updates: [...updates, { ...updates[0], billId: "2" }] }),
      { code: "INVALID_FINGERPRINT" });
    await assert.rejects(write("update_bills", { ...edit, expectedBills: [{ billId, hash: "0".repeat(64) }] }), { code: "BILL_CHANGED" });
    const updated = await write("update_bills", edit);
    assert.ok("bills" in updated && updated.bills[0]!.categoryId === "202");

    const png = await sharp({
      create: { width: 4, height: 4, channels: 4, background: { r: 200, g: 50, b: 50, alpha: 1 } },
    }).png().toBuffer();
    const uploaded = await write("upload_bill_image", { requestId: "upload", imageBase64: png.toString("base64") });
    assert.ok("image" in uploaded && uploaded.image && "pixelsVerified" in uploaded.image && uploaded.image.pixelsVerified);
    await write("set_bill_images", {
      requestId: "attach", billId, mode: "append", uploadRequestIds: ["upload"], expectedBills: await locks(billId),
    });
    const result = await execute(["bill", billId, "--image", "1"], engine);
    assert.ok("image" in result && result.image && "mimeType" in result.image && result.image.mimeType === "image/png");
    assert.equal(result.image.data, png.toString("base64"));

    const transfer = await write("create_transfer", { requestId: "transfer", transfer: {
      bookId: "1", money: 50, fee: 0.06, fromAssetId: "101", targetAssetId: "102", remark: "测试",
    } });
    assert.ok("bill" in transfer);
    const transferId = transfer.bill.id;
    const revised = await write("update_transfer", {
      requestId: "discount", billId: transferId, expectedBills: await locks(transferId), patch: { money: 50, discount: 2 },
    });
    assert.ok("bill" in revised && revised.bill.discount === 2 && revised.bill.fee === 0);
    const refund = await write("create_refund", {
      requestId: "refund", refund: { sourceBillId: billId, money: 4.5, remark: "部分退款" }, expectedBills: await locks(billId),
    });
    assert.ok("bill" in refund);
    const page = await execute(["bills", "--limit", "1", "--offset", "1", "--book", "1"], engine);
    assert.ok("totalCount" in page && page.totalCount === 3 && page.hasMore && page.summary.expense === 4.9);
    const blocked = { requestId: "blocked", deletions: [{ billId }], expectedBills: await locks(billId) };
    await assert.rejects(write("delete_bills", blocked), { code: "BILL_HAS_RELATED_RECORDS" });
    const deleted = await write("delete_bills", {
      requestId: "delete", deletions: [{ billId, cascadeRelatedBills: true }, { billId: transferId }],
      expectedBills: await locks(billId, transferId, refund.bill.id),
    });
    assert.ok("deletedIds" in deleted && deleted.deletedIds.includes(refund.bill.id));
    assert.equal(upstream.getStats().billCount, 0);
    const receipt = await execute(["status", "create"], engine);
    assert.ok("state" in receipt && receipt.state === "confirmed");
  } finally {
    store.close();
  }
});
