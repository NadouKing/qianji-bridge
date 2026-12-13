import assert from "node:assert/strict";
import { describe, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import sharp from "sharp";
import { imageEtag } from "../src/core/attachments.ts";
import { parseQianjiJson, QianjiClient } from "../src/core/protocol.ts";
import { LedgerEngine } from "../src/ledger/engine.ts";
import { LedgerStore } from "../src/ledger/store.ts";
import { createMcpServer } from "../src/mcp.ts";

function createMockUpstream() {
  const bills = new Map<string, Record<string, unknown>>();
  const deletedSincePull = new Set<string>();
  let tokenVersion = 1;
  let loginCount = 0;
  let syncCalls = 0;
  const uploaded = new Map<string, Buffer>();

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.hostname.startsWith("upload")) {
      const form = init?.body as FormData;
      const key = String(form.get("key"));
      const file = form.get("file") as Blob;
      const buf = Buffer.from(await file.arrayBuffer());
      uploaded.set(key, buf);
      return new Response(JSON.stringify({ key, hash: imageEtag(buf) }));
    }
    if (url.origin === "https://billimg.qianjiapp.com") {
      const key = url.pathname.slice(1).split("!")[0]!;
      const buf = uploaded.get(key);
      if (!buf) return new Response("not found", { status: 404 });
      return new Response(new Uint8Array(buf), { headers: { "content-type": "image/png" } });
    }

    const params = new URLSearchParams(String(init?.body ?? ""));
    const utoken = (init?.headers as Headers | undefined)?.get("utoken");

    if (url.pathname === "/account/login") {
      loginCount++;
      return new Response(JSON.stringify({
        ec: 200,
        data: { token: `tok-${tokenVersion}`, user: { id: 88001, name: "tester" }, books: [{ bookid: 1, name: "主力账本", visible: 1 }] },
      }));
    }
    if (utoken !== `tok-${tokenVersion}`) {
      return new Response(JSON.stringify({ ec: 401, em: "utoken 过期" }));
    }
    if (url.pathname === "/book/list") {
      return new Response(JSON.stringify({ ec: 200, data: { list: [{ bookid: 1, name: "主力账本", visible: 1 }] } }));
    }
    if (url.pathname === "/asset/list") {
      const status = Number(params.get("status"));
      return new Response(JSON.stringify({
        ec: 200,
        data: {
          list: status === 0 ? [
            { id: 101, name: "银行卡A", type: 1, status: 0, money: 1000, currency: "CNY" },
            { id: 102, name: "信用卡B", type: 2, status: 0, money: -200, currency: "CNY" },
          ] : [],
        },
      }));
    }
    if (url.pathname === "/category/listv2") {
      return new Response(JSON.stringify({
        ec: 200,
        data: { list: [{ id: 201, name: "必须花", type: 0, parentid: -1 }, { id: 202, name: "可以省", type: 0, parentid: -1 }] },
      }));
    }
    if (url.pathname === "/tag/list") {
      return new Response(JSON.stringify({ ec: 200, data: { list: [{ id: "g1", name: "默认", tags: [{ id: "t1", name: "日常", status: 1 }] }] } }));
    }
    if (url.pathname === "/repeat_task/list") {
      return new Response(JSON.stringify({ ec: 200, data: { list: [] } }));
    }
    if (url.pathname === "/common/uploadtoken") {
      const policy = Buffer.from(JSON.stringify({ upHosts: ["https://up-z2.qiniu.com/"] })).toString("base64url");
      return new Response(JSON.stringify({ ec: 200, data: { v: `ak:sig:${policy}` } }));
    }
    if (url.pathname === "/syncv2/pull") {
      const deletes = [...deletedSincePull];
      deletedSincePull.clear();
      return new Response(JSON.stringify({
        ec: 200,
        data: {
          changes: [...bills.values()],
          deletes,
          categories: [],
          bookid: -1,
          pageoffset: 0,
          hasmore: 0,
          pagesign: "",
          lasttimes: { "-1": 1_700_000_000 },
        },
      }));
    }
    if (url.pathname === "/bill/syncall") {
      syncCalls++;
      const payload = parseQianjiJson(params.get("v")!) as { bills: { changelist?: Record<string, unknown>[]; dellist?: unknown[] } };
      const newIds: string[] = [];
      const updateIds: string[] = [];
      const delIds: string[] = [];
      for (const item of payload.bills.changelist ?? []) {
        const id = JSON.stringify(item.id).replaceAll('"', "");
        const normalized = JSON.parse(JSON.stringify(item)) as Record<string, unknown>;
        normalized.id = id;
        if (bills.has(id)) updateIds.push(id);
        else newIds.push(id);
        bills.set(id, normalized);
        deletedSincePull.delete(id);
      }
      for (const rawId of payload.bills.dellist ?? []) {
        const id = JSON.stringify(rawId).replaceAll('"', "");
        bills.delete(id);
        deletedSincePull.add(id);
        delIds.push(id);
      }
      return new Response(JSON.stringify({
        ec: 200,
        data: { sync_result: { bill: { new_ids: newIds, update_ids: updateIds, del_ids: delIds, conf_ids: [], has_failed: false } } },
      }));
    }
    if (url.pathname === "/bill/refund2") {
      const sourceId = params.get("did")!;
      const body = parseQianjiJson(params.get("v")!) as Record<string, unknown>;
      const source = bills.get(sourceId)!;
      const refundId = body.billid ? JSON.stringify(body.billid).replaceAll('"', "") : "900000000000000001";
      const refund = {
        id: refundId,
        bookid: source.bookid,
        time: body.time,
        type: 20,
        money: body.money,
        remark: body.remark ?? "",
        assetid: body.assetid ? JSON.stringify(body.assetid).replaceAll('"', "") : "-1",
        cateid: "-1",
        extra: { refundsid: sourceId, tags: body.tags ?? [] },
      };
      const sourceExtra = { ...((source.extra as Record<string, unknown>) ?? {}) };
      const rfds = { ...((sourceExtra.rfds as Record<string, number>) ?? {}), [refundId]: Number(body.money) };
      source.extra = { ...sourceExtra, rfds };
      bills.set(refundId, refund);
      return new Response(JSON.stringify({ ec: 200, data: { list: [source, refund] } }));
    }
    return new Response(JSON.stringify({ ec: 404, em: `unknown ${url.pathname}` }));
  };

  return {
    fetchImpl,
    expireToken: () => { tokenVersion++; },
    getStats: () => ({ loginCount, syncCalls, billCount: bills.size }),
  };
}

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
