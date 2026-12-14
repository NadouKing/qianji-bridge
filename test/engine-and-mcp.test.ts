import assert from "node:assert/strict";
import { describe, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import sharp from "sharp";
import { createMockUpstream } from "./mock-upstream.ts";
import { QianjiClient } from "../src/core/protocol.ts";
import { LedgerEngine } from "../src/ledger/engine.ts";
import { LedgerStore } from "../src/ledger/store.ts";
import { createMcpServer } from "../src/mcp.ts";

describe("LedgerEngine and Stdio/InMemory MCP server", () => {
  test("full lifecycle: auto-relogin, CRUD, idempotency, fingerprint lock, transfer, refund, image attach", async () => {
    const upstream = createMockUpstream();
    const store = new LedgerStore(":memory:");
    const engine = new LedgerEngine({
      store,
      client: new QianjiClient({ fetch: upstream.fetchImpl }),
      credentials: () => ({ account: "tester", password: "secret" }),
    });
    const server = createMcpServer(engine);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args });
      return res as { isError?: boolean; structuredContent?: Record<string, unknown>; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };
    };

    try {
      const listed = await client.listTools();
      assert.equal(listed.tools.length, 13);

      // 1. 首次上下文查询自动登录
      const ctx = await call("get_context", { includeBalances: true });
      assert.equal(ctx.isError, undefined);
      assert.equal((ctx.structuredContent!.books as unknown[]).length, 1);

      // 2. 模拟 token 过期，验证自动重登无感恢复
      upstream.expireToken();
      const syncRes = await call("sync_ledger", {});
      assert.equal(syncRes.isError, undefined);
      assert.equal(upstream.getStats().loginCount, 2);

      // 3. 创建账单 + 幂等回放 + 参数冲突拒绝
      const created = await call("create_bills", {
        requestId: "req-create-1",
        bills: [{ bookId: "1", type: 0, money: 9.4, categoryId: "201", assetId: "102", remark: "测试超市", time: 1_765_400_000 }],
      });
      assert.equal(created.isError, undefined);
      const billId = ((created.structuredContent!.bills as Array<{ id: string }>)[0]!).id;
      const callsAfterCreate = upstream.getStats().syncCalls;

      const replayed = await call("create_bills", {
        requestId: "req-create-1",
        bills: [{ bookId: "1", type: 0, money: 9.4, categoryId: "201", assetId: "102", remark: "测试超市", time: 1_765_400_000 }],
      });
      assert.equal(replayed.structuredContent!.replayed, true);
      assert.equal(upstream.getStats().syncCalls, callsAfterCreate);

      const conflict = await call("create_bills", {
        requestId: "req-create-1",
        bills: [{ bookId: "1", type: 0, money: 99, categoryId: "201", assetId: "102", remark: "篡改" }],
      });
      assert.equal(conflict.isError, true);

      // 4. 指纹锁防覆盖 + 正常修改
      const detail = await call("get_bill", { billId });
      const fp = detail.structuredContent!.fingerprint as string;
      const stale = await call("update_bills", {
        expectedBills: [{ billId, hash: "0".repeat(64) }],
        updates: [{ billId, patch: { categoryId: "202" } }],
      });
      assert.equal(stale.isError, true);

      const updated = await call("update_bills", {
        requestId: "req-update-1",
        expectedBills: [{ billId, hash: fp }],
        updates: [{ billId, patch: { categoryId: "202" } }],
      });
      assert.equal(updated.isError, undefined);
      assert.equal(((updated.structuredContent!.bills as Array<{ categoryId: string }>)[0]!).categoryId, "202");

      // 5. 上传图片 + 关联附件 + 通过 get_bill imageIndex 直读原图
      const png = await sharp({
        create: { width: 4, height: 4, channels: 4, background: { r: 200, g: 50, b: 50, alpha: 1 } },
      }).png().toBuffer();
      const uploaded = await call("manage_attachments", {
        action: "upload",
        requestId: "req-upload-1",
        imageBase64: png.toString("base64"),
      });
      assert.equal(uploaded.isError, undefined);
      assert.equal((uploaded.structuredContent!.image as { pixelsVerified: boolean }).pixelsVerified, true);

      const attached = await call("manage_attachments", {
        action: "attach",
        requestId: "req-attach-1",
        billId,
        mode: "append",
        uploadRequestIds: ["req-upload-1"],
      });
      assert.equal(attached.isError, undefined);

      const withImage = await call("get_bill", { billId, imageIndex: 1 });
      const imageBlock = withImage.content.find((c) => c.type === "image");
      assert.equal(imageBlock?.mimeType, "image/png");
      assert.equal(imageBlock?.data, png.toString("base64"));

      // 6. 转账（含手续费 -> 改为优惠）与退款
      const transfer = await call("manage_transfer", {
        action: "create",
        bookId: "1",
        money: 50,
        fee: 0.06,
        fromAssetId: "101",
        targetAssetId: "102",
        remark: "基金周结测试",
      });
      assert.equal(transfer.isError, undefined);
      const transferId = (transfer.structuredContent!.bill as { id: string }).id;
      const transferUpdated = await call("manage_transfer", {
        action: "update",
        billId: transferId,
        money: 50,
        discount: 2,
      });
      assert.equal((transferUpdated.structuredContent!.bill as { discount: number }).discount, 2);
      assert.equal((transferUpdated.structuredContent!.bill as { fee: number }).fee, 0);

      const refund = await call("manage_refund", { action: "create", sourceBillId: billId, money: 4.5, remark: "部分退款" });
      assert.equal(refund.isError, undefined);
      const refundId = (refund.structuredContent!.bill as { id: string }).id;

      // 未确认级联删除含退款源账单应被拒绝，确认后删除干净
      const blockedDelete = await call("delete_bills", { deletions: [{ billId }] });
      assert.equal(blockedDelete.isError, true);

      const deleted = await call("delete_bills", { deletions: [{ billId, cascadeRelatedBills: true }, { billId: transferId }] });
      assert.equal(deleted.isError, undefined);
      assert.ok((deleted.structuredContent!.deletedIds as string[]).includes(refundId));
      assert.equal(upstream.getStats().billCount, 0);

      const receipt = await call("get_operation_status", { requestId: "req-create-1" });
      assert.equal((receipt.structuredContent!.operation as { state: string }).state, "confirmed");
    } finally {
      await client.close();
      await server.close();
      store.close();
    }
  });
});
