import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import test from "./context.ts";
import { BindingTicketManager } from "../src/auth.ts";
import { readBillImage, uploadImage } from "../src/attachments.ts";
import { Store } from "../src/data-store.ts";
import { AppError } from "../src/errors.ts";
import { createHttpApplication, createShutdown, startServer } from "../src/http-server.ts";
import { OperationJournal } from "../src/operation-journal.ts";
import { QianjiClient } from "../src/qianji-client.ts";
import { publicAssetGroups } from "../src/qianji-mappers.ts";
import { MoneyTrackService } from "../src/qianji-service.ts";
import { ServerStore } from "../src/server-store.ts";
import { inTimeZone, localDate, localSecond } from "../src/time.ts";

test("localSecond handles mixed-sign month/day overflow and January credit card daysAfterStatement", () => {
  inTimeZone("Asia/Shanghai", () => {
    assert.equal(localDate(localSecond(2027, 0, 25)), "2026-12-25");
    assert.equal(localDate(localSecond(2027, 2, 0)), "2027-01-31");
  });

  const janNow = Date.UTC(2027, 0, 5, 4, 0, 0);
  const groups = publicAssetGroups([{
    id: "1001",
    name: "测试信用卡",
    type: 2,
    stype: 21,
    money: 0,
    currency: "CNY",
    credit: { statedate: 10, paydate2: "20d", limit: 10000 },
  }], false, "CNY", janNow);
  const card = (groups[0] as { children: Array<Record<string, unknown>> }).children[0]!;
  assert.ok(card.credit);
  const credit = card.credit as Record<string, unknown>;
  assert.equal(typeof credit.nextRepaymentDate, "number");
  assert.equal(localDate(credit.nextRepaymentDate as number), "2027-01-30");
});

test("reimburseBills uses source currency cap and rounds per-bill bv/tv to 2 decimals", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const pat = store.createPat("reimburse-fx", null);
  const account = store.bindPat(pat.id, "1", "tok", "user");
  const now = Date.UTC(2026, 6, 15, 4, 0, 0);
  const ts = Math.floor(now / 1000);
  store.setUserCache(account.id, {
    id: "1",
    viptype: 4,
    vipstart: ts - 60,
    vipend: ts + 86400,
    __baseCurrency: "CNY",
    __multiCurrencyEnabled: true,
  }, now);
  store.setCatalogCache(account.id, "books", "", [{ bookid: "1", userid: "1", name: "默认", visible: 1 }], now);
  store.setCatalogCache(account.id, "assets", "", [
    { id: "10", name: "人民币卡", type: 1, stype: 11, money: 500, currency: "CNY", status: 0 },
  ], now);
  store.setCatalogCache(account.id, "categories", "1", [
    { id: "20", name: "差旅", type: 0, bookid: "1", level: 1, parentid: "-1" },
  ], now);
  store.setCatalogCache(account.id, "currencies", "", [
    { code: "CNY", name: "人民币", rate: 1 },
    { code: "USD", name: "美元", rate: 7.2 },
  ], now);

  const sourceBills = [
    {
      id: "101", bookid: "1", userid: "1", type: 5, money: 72, cateid: "20", assetid: "10",
      fromid: "-1", targetid: "-1", time: ts - 3600, createtime: ts - 3600, updatetime: ts - 3600,
      remark: "usd 1", status: 2,
      extra: { curr: { ss: "USD", sv: 10, bs: "CNY", bv: 72, ts: "CNY", tv: 72 } },
    },
    {
      id: "102", bookid: "1", userid: "1", type: 5, money: 144, cateid: "20", assetid: "10",
      fromid: "-1", targetid: "-1", time: ts - 3500, createtime: ts - 3500, updatetime: ts - 3500,
      remark: "usd 2", status: 2,
      extra: { curr: { ss: "USD", sv: 20, bs: "CNY", bv: 144, ts: "CNY", tv: 144 } },
    },
  ];
  store.applySyncBatch(account.id, {
    changes: sourceBills,
    deletes: [],
    invalidatedCategoryScopes: [],
    lasttimes: [],
  });

  let submittedData: Record<string, { curr?: { sv: number; bv: number; tv?: number } }> | undefined;
  let createdChildren: Record<string, unknown>[] = [];
  const client = new QianjiClient({
    now: () => now,
    fetch: async (url, init) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === "/client/init") {
        return Response.json({
          ec: 200,
          data: {
            userinfo: { id: "1", viptype: 4, vipstart: ts - 60, vipend: ts + 86400 },
            configs: { currency: "CNY", mult_currency: "1" },
          },
        });
      }
      if (pathname === "/currency/listv2") {
        return Response.json({ ec: 200, data: { list: [{ code: "CNY", rate: 1 }, { code: "USD", rate: 7.2 }] } });
      }
      if (pathname === "/tag/list") {
        return Response.json({ ec: 200, data: { list: [] } });
      }
      if (pathname === "/asset/list") {
        return Response.json({
          ec: 200,
          data: { list: [{ id: "10", name: "人民币卡", type: 1, stype: 11, money: 500, currency: "CNY", status: 0 }] },
        });
      }
      if (pathname === "/baoxiao/baoxiao") {
        const body = new URLSearchParams(String(init?.body ?? ""));
        submittedData = JSON.parse(body.get("v") ?? "{}") as typeof submittedData;
        createdChildren = [
          {
            id: "201", bookid: "1", userid: "1", type: 21, money: 66.67, cateid: "20", assetid: "10",
            fromid: "-1", targetid: "-1", time: ts, createtime: ts, updatetime: ts, remark: "", status: 2,
            extra: { bxsid: "101", curr: { ss: "USD", sv: 10, bs: "CNY", bv: 66.67, ts: "CNY", tv: 66.67 } },
          },
          {
            id: "202", bookid: "1", userid: "1", type: 21, money: 133.33, cateid: "20", assetid: "10",
            fromid: "-1", targetid: "-1", time: ts, createtime: ts, updatetime: ts, remark: "", status: 2,
            extra: { bxsid: "102", curr: { ss: "USD", sv: 20, bs: "CNY", bv: 133.33, ts: "CNY", tv: 133.33 } },
          },
        ];
        const updatedSources = [
          { ...sourceBills[0], extra: { ...sourceBills[0]!.extra, bxs: { "201": 10 } } },
          { ...sourceBills[1], extra: { ...sourceBills[1]!.extra, bxs: { "202": 20 } } },
        ];
        return Response.json({ ec: 200, data: { bills: [...updatedSources, ...createdChildren] } });
      }
      if (pathname === "/syncv2/pull") {
        return Response.json({
          ec: 200,
          data: {
            changes: createdChildren.length > 0 ? [
              { ...sourceBills[0], extra: { ...sourceBills[0]!.extra, bxs: { "201": 10 } } },
              { ...sourceBills[1], extra: { ...sourceBills[1]!.extra, bxs: { "202": 20 } } },
              ...createdChildren,
            ] : [],
            deletes: [],
            categories: [],
            bookid: "1",
            pageoffset: 0,
            hasmore: 0,
            pagesign: "",
            lasttimes: [],
          },
        });
      }
      throw new Error("Unexpected URL: " + pathname);
    },
  });

  const service = new MoneyTrackService(store, client, () => now);
  await service.reimburseBills(account.id, {
    sourceBillIds: ["101", "102"],
    assetId: "10",
    money: 30,
    time: ts,
    currencyConversion: { targetAmount: 200, baseAmount: 200 },
  });

  assert.ok(submittedData);
  assert.equal(submittedData["101"]?.curr?.sv, 10);
  assert.equal(submittedData["102"]?.curr?.sv, 20);
  assert.equal(submittedData["101"]?.curr?.bv, 66.67);
  assert.equal(submittedData["102"]?.curr?.bv, 133.33);
  assert.equal(submittedData["101"]?.curr?.tv, 66.67);
  assert.equal(submittedData["102"]?.curr?.tv, 133.33);
});

test("subcategory-only budget excludes unbudgeted sibling spending from dailyStatistics", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const pat = store.createPat("budget-sub", null);
  const account = store.bindPat(pat.id, "1", "tok", "user");
  const now = Date.UTC(2026, 6, 15, 4, 0, 0);
  store.setUserCache(account.id, { id: "1", viptype: -1, __baseCurrency: "CNY" }, now);
  store.setCatalogCache(account.id, "books", "", [{ bookid: "1", userid: "1", name: "默认", visible: 1 }], now);
  store.setCatalogCache(account.id, "categories", "1", [
    {
      id: "10", name: "餐饮", type: 0, bookid: "1", level: 1, parentid: "-1",
      sublist: [
        { id: "11", name: "正餐", type: 0, bookid: "1", level: 2, parentid: "10" },
        { id: "12", name: "零食", type: 0, bookid: "1", level: 2, parentid: "10" },
      ],
    },
  ], now);
  store.applySyncBatch(account.id, {
    changes: [{
      id: "501", bookid: "1", userid: "1", type: 0, money: 100, cateid: "12", assetid: "-1",
      time: Math.floor(Date.UTC(2026, 6, 10, 4, 0, 0) / 1000),
      createtime: Math.floor(Date.UTC(2026, 6, 10, 4, 0, 0) / 1000),
      updatetime: Math.floor(Date.UTC(2026, 6, 10, 4, 0, 0) / 1000),
      remark: "sibling spend", status: 2,
    }],
    deletes: [],
    invalidatedCategoryScopes: [],
    lasttimes: [],
  });
  const client = new QianjiClient({
    now: () => now,
    fetch: async () => Response.json({ ec: 200, data: { list: [{ bookid: 1, flag: 2, cateid: 11, money: 500 }] } }),
  });
  const service = new MoneyTrackService(store, client, () => now);
  const budget = await service.getBudget(account.id, {
    bookId: "1",
    period: { kind: "month", year: 2026, month: 7 },
    includeDailyStatistics: true,
  });
  assert.equal((budget.summary as { used: number }).used, 0);
  const days = budget.dailyStatistics as Array<{ date: string; spend: number; cumulativeSpend: number }>;
  const july10 = days.find((d) => d.date === "2026-07-10");
  assert.ok(july10);
  assert.equal(july10.spend, 0);
  assert.equal(july10.cumulativeSpend, 0);
});

test("exportBills continuation succeeds when maxRows is smaller than cursor page size", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const pat = store.createPat("export-cursor", null);
  const account = store.bindPat(pat.id, "1", "tok", "user");
  const now = Date.UTC(2026, 6, 15, 4, 0, 0);
  store.setUserCache(account.id, { id: "1", viptype: -1, __baseCurrency: "CNY" }, now);
  store.setCatalogCache(account.id, "books", "", [{ bookid: "1", userid: "1", name: "默认", visible: 1 }], now);
  const ts = Math.floor(now / 1000);
  const changes = Array.from({ length: 15 }, (_, i) => ({
    id: String(1000 + i), bookid: "1", userid: "1", type: 0, money: i + 1, cateid: "-1", assetid: "-1",
    time: ts - i * 60, createtime: ts - i * 60, updatetime: ts - i * 60, remark: `r${i}`, status: 2,
  }));
  store.applySyncBatch(account.id, { changes, deletes: [], invalidatedCategoryScopes: [], lasttimes: [] });
  const service = new MoneyTrackService(store, new QianjiClient({ now: () => now }), () => now);

  const first = await service.exportBills(account.id, { format: "json", maxRows: 10, bookId: "1" });
  assert.equal(first.rowCount, 10);
  assert.ok(first.nextCursor);

  const second = await service.exportBills(account.id, { format: "json", maxRows: 3, bookId: "1", cursor: first.nextCursor });
  assert.equal(second.rowCount, 3);
  assert.ok(second.nextCursor);
});

test("ServerStore MySQL 8 uppercase COLUMN_NAME re-initialization succeeds", async () => {
  const store = new ServerStore(new URL("mysql://user:pass@127.0.0.1:3306/qianji"));
  (store as unknown as { sql: { unsafe: (q: string) => Promise<unknown[]> } }).sql = {
    unsafe: async (q: string) => {
      if (q.includes("information_schema.tables")) {
        return ["qianji_schema_versions", "accounts", "pats", "sync_state", "catalog_cache", "bills"].map((TABLE_NAME) => ({ TABLE_NAME }));
      }
      if (q.includes("FROM qianji_schema_versions")) return [{ version: 3 }];
      if (q.includes("information_schema.columns")) {
        return [{ COLUMN_NAME: "login_identifier" }, { COLUMN_NAME: "time_zone" }];
      }
      throw new Error("Unexpected query: " + q);
    },
  };
  await store.initialize();
});

test("OperationJournal review methods handle missing journal file without 500 or creating empty file", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "qj-journal-missing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const journal = new OperationJournal(root);

  await assert.rejects(
    () => journal.assertExplicitRejection("uid-1", "req-1", "update_bills", {}),
    (err: unknown) => err instanceof AppError && err.code === "REQUEST_ID_CONFLICT",
  );
  await assert.rejects(
    () => journal.confirmExplicitRejection("uid-1", "req-1", "update_bills", {}),
    (err: unknown) => err instanceof AppError && err.code === "REQUEST_ID_CONFLICT",
  );
  await assert.rejects(
    () => journal.writeAwaitingReview("uid-1", "req-1", "create_repeat_task", {}),
    (err: unknown) => err instanceof AppError && err.code === "REQUEST_ID_CONFLICT",
  );
  await assert.rejects(
    () => journal.recordWriteReview("uid-1", "req-1", { hash: "h", updatedAt: 1 }, {}, "createdDebtMatched"),
    (err: unknown) => err instanceof AppError && err.code === "OPERATION_REVIEW_CONFLICT",
  );
});

test("OperationJournal does not persist InputRequiredResult (QIANJI_TOKEN_INVALID) or lock requestId", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "qj-journal-elicit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const journal = new OperationJournal(root);
  let calls = 0;

  const first = await journal.execute("uid-elicit", "req-elicit-1", "create_bills", { bills: [] }, async () => {}, async () => {
    calls += 1;
    return {
      inputRequests: [{ mode: "url", message: "请重新登录", url: "http://127.0.0.1:3000/connect?ticket=" + "a".repeat(64) }],
    } as never;
  });
  assert.ok("inputRequests" in first);
  assert.equal((await journal.status("uid-elicit", "req-elicit-1")).state, "notFound");

  const second = await journal.execute("uid-elicit", "req-elicit-1", "create_bills", { bills: [] }, async () => {}, async () => {
    calls += 1;
    return { content: [{ type: "text", text: "{\"ok\":true}" }], structuredContent: { ok: true } };
  });
  assert.equal(calls, 2);
  assert.ok("content" in second && !second.isError);
  assert.equal((await journal.status("uid-elicit", "req-elicit-1")).state, "confirmed");
});

test("BindingTicketManager caps tickets per PAT and limits failed login attempts per ticket", async () => {
  const now = 1_000_000;
  const tickets = new BindingTicketManager(() => now);
  const issued: string[] = [];
  for (let i = 0; i < 10; i++) issued.push(tickets.issue(1).token);

  assert.equal(tickets.inspect(issued[0]!), undefined);
  const latest = issued[issued.length - 1]!;
  assert.equal(tickets.inspect(latest)?.patId, 1);

  const req = () => new Request("http://127.0.0.1:3000/connect", {
    method: "POST",
    headers: { authorization: `Bearer ${latest}` },
  });
  for (let i = 0; i < 10; i++) {
    await assert.rejects(
      () => tickets.redeem(req(), async () => { throw new AppError("QIANJI_LOGIN_FAILED", "密码错误", 401); }),
      (err: unknown) => err instanceof AppError && err.code === "QIANJI_LOGIN_FAILED",
    );
  }
  await assert.rejects(
    () => tickets.redeem(req(), async () => ({ ok: true })),
    (err: unknown) => err instanceof AppError && err.code === "BINDING_LINK_INVALID",
  );
});

test("startServer enforces pre-auth request body limit at node:http layer", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qj-http-limit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const adminPat = "mt_pat_" + "a".repeat(32);
  const started = await startServer({
    host: "127.0.0.1",
    port: 0,
    databasePath: join(dir, "qianji.db"),
    publicMcpUrl: new URL("http://127.0.0.1:3000/mcp"),
    apiServer: new URL("https://api.qianjiapp.com"),
    superadminPat: adminPat,
  });
  const shutdown = createShutdown(Promise.resolve(started));
  t.after(() => shutdown());
  const address = started.server.address();
  assert.ok(address && typeof address === "object");

  const oversized = "x".repeat(40_000);
  const response = await fetch(`http://127.0.0.1:${address.port}/nonexistent`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: oversized,
  });
  assert.equal(response.status, 413);
});

test("unbound PAT calling write tool triggers URL elicitation instead of raw error", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const pat = store.createPat("unbound-write", null);
  const service = new MoneyTrackService(store, new QianjiClient());
  const tickets = new BindingTicketManager();
  const app = createHttpApplication({
    host: "127.0.0.1",
    port: 3000,
    databasePath: ":memory:",
    publicMcpUrl: new URL("http://test.local/mcp"),
    apiServer: new URL("https://api.qianjiapp.com"),
    superadminPat: "mt_pat_" + "b".repeat(32),
  }, store, service, tickets);
  t.after(() => app.close());

  const client = new Client(
    { name: "unbound-write-test", version: "1.0.0" },
    { capabilities: { elicitation: { url: {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  let elicited = 0;
  client.setRequestHandler("elicitation/create", async () => {
    elicited += 1;
    return { action: "cancel" };
  });
  const customFetch: typeof fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => app.fetch(new Request(input, init)),
    { preconnect: () => {} },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
    authProvider: { token: async () => pat.token },
    fetch: customFetch,
  }));
  t.after(() => client.close());

  await client.callTool({ name: "set_time_zone", arguments: { timeZone: "Asia/Shanghai" } });
  assert.equal(elicited, 1);
});

test("attachments readBillImage rejects malformed URL with AppError and uploadImage guards JSON null", async () => {
  await assert.rejects(
    () => readBillImage(fetch, "not-a-valid-url"),
    (err: unknown) => err instanceof AppError && err.code === "INVALID_BILL_IMAGE_URL",
  );
  const tinyPng = await sharp({
    create: { width: 1, height: 1, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
  }).png().toBuffer();
  const fakeToken = `ak:sig:${Buffer.from(JSON.stringify({ scope: "qj:key", upHosts: ["https://upload.qiniu.com/"] })).toString("base64url")}`;
  await assert.rejects(
    () => uploadImage(async () => new Response("null", { status: 200 }), "uid-1", tinyPng, fakeToken),
    (err: unknown) => err instanceof AppError && err.code === "IMAGE_UPLOAD_UNCERTAIN",
  );
});

test("deleteEmpty asset does not falsely match numeric credit statedate/paydate/limit as ID reference", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const pat = store.createPat("delete-small-id", null);
  const account = store.bindPat(pat.id, "1", "tok", "user");
  const now = Date.UTC(2026, 6, 15, 4, 0, 0);
  store.setUserCache(account.id, { id: "1", viptype: -1, __baseCurrency: "CNY" }, now);
  store.setCatalogCache(account.id, "books", "", [{ bookid: "1", userid: "1", name: "默认", visible: 1 }], now);
  store.applySyncBatch(account.id, { changes: [], deletes: [], invalidatedCategoryScopes: [], lasttimes: [] });

  let deleted = false;
  const assets = [
    { id: "15", userid: "1", name: "空钱包", type: 1, stype: 11, money: 0, currency: "CNY" },
    { id: "200", userid: "1", name: "信用卡", type: 2, stype: 21, money: 0, currency: "CNY", credit: { statedate: 15, paydate: 25, limit: 10000 } },
  ];
  const client = new QianjiClient({
    now: () => now,
    fetch: async (url) => {
      const p = new URL(String(url)).pathname;
      if (p === "/asset/list") return Response.json({ ec: 200, data: { list: deleted ? [assets[1]] : assets } });
      if (p === "/repeat_task/list" || p === "/installment/list" || p === "/asset/listloan") return Response.json({ ec: 200, data: { list: [] } });
      if (p === "/syncv2/pull") return Response.json({ ec: 200, data: { changes: [], deletes: [], categories: [], bookid: "1", pageoffset: 0, hasmore: 0, pagesign: "", lasttimes: [] } });
      if (p === "/asset/deletecheck") return Response.json({ ec: 200, data: { installcount: 0, repeatcount: 0 } });
      if (p === "/asset/delete") { deleted = true; return Response.json({ ec: 200, data: {} }); }
      throw new Error("Unexpected URL: " + p);
    },
  });
  const service = new MoneyTrackService(store, client, () => now);
  const obj = await service.getCatalogObject(account.id, "asset", "15");
  const result = await service.manageCatalog(account.id, {
    kind: "asset",
    action: "deleteEmpty",
    id: "15",
    expectedVersion: obj.version,
  });
  assert.equal((result as { deleted: boolean }).deleted, true);
});
