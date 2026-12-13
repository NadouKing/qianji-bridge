import { homedir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { toErrorPayload } from "./core/errors.ts";
import { LedgerEngine } from "./ledger/engine.ts";
import { LedgerStore } from "./ledger/store.ts";
import { parseStatementFile } from "./statement/parser.ts";
import { reconcileRecords } from "./statement/reconcile.ts";

const SERVER_INSTRUCTIONS = `钱迹单用户本机 MCP 桥接（qianji-bridge v2）：
1. 默认只读：查询、对账、解析账单均不修改钱迹；写入须取得用户当次明确授权。
2. 先读上下文：写账前用 get_context 获取真实账本/资产/分类/标签 ID，绝不猜测 ID。
3. 写前锁指纹、写后自动核验：修改或删除已有账单前，用 get_bill 读取最新 fingerprint 填入 expectedBills，并传入稳定的 requestId；结果不明时先调 get_operation_status 核查，禁止盲目重发。
4. 本地账单解析：parse_statement 在内存中直接解析微信 .xlsx、支付宝 .csv 与加密 .zip（解压码经环境变量传入），绝不落盘明文或泄漏密码。`;

const expectedBillsSchema = z.array(z.object({
  billId: z.string(),
  hash: z.string(),
})).optional();

export function defaultDbPath(): string {
  return process.env.QIANJI_DB_PATH?.trim() || join(homedir(), ".local", "share", "qianji-bridge", "ledger.db");
}

function ok(data: Record<string, unknown>, extraContent: Array<{ type: "image"; data: string; mimeType: string }> = []) {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(data) },
      ...extraContent,
    ],
    structuredContent: data,
  };
}

function fail(error: unknown) {
  const payload = { error: toErrorPayload(error) };
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

/** 创建注册了 13 个高内聚业务工具的 MCP Server 实例。 */
export function createMcpServer(engine: LedgerEngine): McpServer {
  const server = new McpServer(
    { name: "qianji-bridge", version: "2.0.0" },
    { instructions: SERVER_INSTRUCTIONS },
  );

  const register = <T extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: T,
    handler: (args: z.infer<z.ZodObject<T>>) => Promise<ReturnType<typeof ok>>,
  ) => {
    const schema = z.object(shape);
    server.registerTool(name, { description, inputSchema: schema }, async (rawArgs: unknown) => {
      try {
        return await handler(schema.parse(rawArgs));
      } catch (error) {
        return fail(error);
      }
    });
  };

  register(
    "sync_ledger",
    "增量或全量同步钱迹账单与目录缓存",
    {
      full: z.boolean().optional().describe("是否全量重拉（默认增量同步）"),
      refreshCatalogs: z.boolean().optional().describe("是否同时失效目录缓存（默认 true）"),
    },
    async (args) => ok(await engine.sync(args)),
  );

  register(
    "get_context",
    "一次获取钱迹账本、资产、分类、标签与周期任务目录",
    {
      bookId: z.string().optional().describe("指定分类所属账本 ID，默认第一个可见账本"),
      includeBalances: z.boolean().optional().describe("是否返回资产余额（默认 false）"),
      includeHidden: z.boolean().optional().describe("是否包含隐藏账本/资产/归档标签"),
      refresh: z.boolean().optional().describe("是否跳过本地目录缓存强制刷新"),
    },
    async (args) => ok(await engine.getContext(args)),
  );

  register(
    "query_bills",
    "按账本、日期区间、类型、分类、资产、标签或关键词查询账单并返回精确收支汇总",
    {
      bookId: z.string().optional(),
      startDate: z.string().optional().describe("开始日期 YYYY-MM-DD（Asia/Shanghai）"),
      endDate: z.string().optional().describe("结束日期 YYYY-MM-DD（Asia/Shanghai）"),
      startTime: z.number().int().optional(),
      endTime: z.number().int().optional(),
      types: z.array(z.number().int()).optional().describe("账单类型：0支出 1收入 2转账 3信用卡还款 5待报销 15报销入账 20退款"),
      categoryId: z.string().optional(),
      assetId: z.string().optional(),
      remarkKeyword: z.string().optional(),
      tagIds: z.array(z.string()).optional(),
      minMoney: z.number().optional(),
      maxMoney: z.number().optional(),
      sort: z.enum(["timeDesc", "timeAsc", "moneyDesc", "moneyAsc"]).optional(),
      limit: z.number().int().min(1).max(2000).optional(),
      offset: z.number().int().min(0).optional(),
      refresh: z.boolean().optional().describe("查询前是否先增量同步"),
    },
    async (args) => ok(await engine.queryBills(args)),
  );

  register(
    "get_bill",
    "读取单笔或多笔账单完整详情与防覆盖指纹；传 billId + imageIndex 可直接查看附件原图",
    {
      billId: z.string().optional().describe("单笔账单 ID"),
      billIds: z.array(z.string()).min(1).max(100).optional().describe("批量账单 ID 列表"),
      imageIndex: z.number().int().min(1).optional().describe("从 1 开始的附件序号（仅配合 billId 使用）"),
      refresh: z.boolean().optional(),
    },
    async (args) => {
      if (args.billId) {
        const res = await engine.getBill(args.billId, { refresh: args.refresh, imageIndex: args.imageIndex });
        const img = res.image
          ? [{ type: "image" as const, data: res.image.data, mimeType: res.image.mimeType }]
          : [];
        const { image: _omit, ...body } = res;
        return ok(body, img);
      }
      if (args.billIds?.length) {
        return ok(await engine.getBills(args.billIds, { refresh: args.refresh }));
      }
      throw new Error("请提供 billId 或 billIds");
    },
  );

  register(
    "parse_statement",
    "纯内存解析微信 .xlsx、支付宝 .csv 或加密 .zip 账单；传入 bookId 与日期范围时自动与钱迹账单预对账并按同卡同备注预归组",
    {
      files: z.array(z.string()).min(1).describe("本地微信 .xlsx / 支付宝 .csv / .zip 文件路径列表"),
      passwordEnv: z.string().optional().describe("加密 ZIP 解压码所在的环境变量名（默认 BILL_ZIP_PASSWORD）"),
      bookId: z.string().optional().describe("提供时触发与该账本的只读预对账"),
      startDate: z.string().optional().describe("预对账起始日期 YYYY-MM-DD"),
      endDate: z.string().optional().describe("预对账结束日期 YYYY-MM-DD"),
      accountHints: z.array(z.object({ contains: z.string(), assetId: z.string() })).optional(),
      aliasHints: z.array(z.object({ source: z.string(), target: z.string() })).optional(),
      refresh: z.boolean().optional(),
    },
    async (args) => {
      const parsedList = await Promise.all(
        args.files.map((file) => parseStatementFile(file, { passwordEnv: args.passwordEnv })),
      );
      const allRecords = parsedList.flatMap((p) => p.records);
      if (!args.bookId) {
        return ok({
          files: parsedList.map((p) => ({ source: p.source, recordCount: p.recordCount })),
          totalRecords: allRecords.length,
          records: allRecords,
        });
      }
      const queried = await engine.queryBills({
        bookId: args.bookId,
        startDate: args.startDate,
        endDate: args.endDate,
        limit: 2000,
        refresh: args.refresh ?? true,
      });
      const startTime = args.startDate ? Math.min(...queried.bills.map((b) => b.time), Number.MAX_SAFE_INTEGER) : undefined;
      const inRange = allRecords.filter((r) => {
        if (args.startDate && r.dateTime.slice(0, 10) < args.startDate) return false;
        if (args.endDate && r.dateTime.slice(0, 10) > args.endDate) return false;
        return true;
      });
      const summary = reconcileRecords(inRange, queried.bills, {
        accounts: args.accountHints,
        aliases: args.aliasHints,
      });
      return ok({
        files: parsedList.map((p) => ({ source: p.source, recordCount: p.recordCount })),
        totalParsed: allRecords.length,
        inRangeCount: inRange.length,
        ledgerBillCount: queried.totalCount,
        ...(startTime !== undefined ? {} : {}),
        reconciliation: summary,
      });
    },
  );

  register(
    "create_bills",
    "批量创建普通支出、收入或待报销支出（自动同步回读核验）",
    {
      bills: z.array(z.object({
        bookId: z.string().optional(),
        time: z.number().int().optional(),
        type: z.union([z.literal(0), z.literal(1)]),
        money: z.number().positive(),
        discount: z.number().min(0).optional(),
        categoryId: z.string(),
        assetId: z.string().nullable().optional(),
        remark: z.string().optional(),
        tagIds: z.array(z.string()).optional(),
        reimbursable: z.boolean().optional(),
        excludeFromIncomeExpense: z.boolean().optional(),
        excludeFromBudget: z.boolean().optional(),
      })).min(1),
      requestId: z.string().optional(),
    },
    async (args) => ok(await engine.createBills(args.bills, { requestId: args.requestId })),
  );

  register(
    "update_bills",
    "批量局部修改普通收支或待报销支出（保留原附件与未改字段，支持 expectedBills 指纹锁）",
    {
      updates: z.array(z.object({
        billId: z.string(),
        patch: z.object({
          bookId: z.string().optional(),
          time: z.number().int().optional(),
          money: z.number().positive().optional(),
          discount: z.number().min(0).optional(),
          categoryId: z.string().optional(),
          assetId: z.string().nullable().optional(),
          remark: z.string().optional(),
          tagIds: z.array(z.string()).optional(),
          reimbursable: z.boolean().optional(),
          excludeFromIncomeExpense: z.boolean().optional(),
          excludeFromBudget: z.boolean().optional(),
        }),
      })).min(1),
      requestId: z.string().optional(),
      expectedBills: expectedBillsSchema,
    },
    async (args) => ok(await engine.updateBills(args.updates, {
      requestId: args.requestId,
      expectedBills: args.expectedBills,
    })),
  );

  register(
    "delete_bills",
    "批量删除账单（支持 expectedBills 指纹锁与关联退款/报销级联确认）",
    {
      deletions: z.array(z.object({
        billId: z.string(),
        cascadeRelatedBills: z.boolean().optional(),
      })).min(1),
      requestId: z.string().optional(),
      expectedBills: expectedBillsSchema,
    },
    async (args) => ok(await engine.deleteBills(args.deletions, {
      requestId: args.requestId,
      expectedBills: args.expectedBills,
    })),
  );

  register(
    "manage_transfer",
    "创建或修改转账／信用卡还款（支持手续费 fee 或立减 discount，二选一）",
    {
      action: z.enum(["create", "update"]),
      billId: z.string().optional().describe("action=update 时必填"),
      bookId: z.string().optional(),
      time: z.number().int().optional(),
      money: z.number().positive().optional(),
      fromAssetId: z.string().optional(),
      targetAssetId: z.string().optional(),
      creditRepayment: z.boolean().optional(),
      fee: z.number().min(0).optional(),
      discount: z.number().min(0).optional(),
      remark: z.string().optional(),
      tagIds: z.array(z.string()).optional(),
      excludeFromIncomeExpense: z.boolean().optional(),
      excludeFromBudget: z.boolean().optional(),
      requestId: z.string().optional(),
      expectedBills: expectedBillsSchema,
    },
    async (args) => {
      const opts = { requestId: args.requestId, expectedBills: args.expectedBills };
      if (args.action === "create") {
        if (args.money === undefined || !args.fromAssetId || !args.targetAssetId) {
          throw new Error("create 转账必须提供 money、fromAssetId 与 targetAssetId");
        }
        return ok(await engine.createTransfer({
          bookId: args.bookId, time: args.time, money: args.money,
          fromAssetId: args.fromAssetId, targetAssetId: args.targetAssetId,
          creditRepayment: args.creditRepayment, fee: args.fee, discount: args.discount,
          remark: args.remark, tagIds: args.tagIds,
          excludeFromIncomeExpense: args.excludeFromIncomeExpense,
          excludeFromBudget: args.excludeFromBudget,
        }, opts));
      }
      if (!args.billId) throw new Error("update 转账必须提供 billId");
      return ok(await engine.updateTransfer(args.billId, {
        bookId: args.bookId, time: args.time, money: args.money,
        fromAssetId: args.fromAssetId, targetAssetId: args.targetAssetId,
        creditRepayment: args.creditRepayment, fee: args.fee, discount: args.discount,
        remark: args.remark, tagIds: args.tagIds,
        excludeFromIncomeExpense: args.excludeFromIncomeExpense,
        excludeFromBudget: args.excludeFromBudget,
      }, opts));
    },
  );

  register(
    "manage_refund",
    "创建、修改或删除退款子账单",
    {
      action: z.enum(["create", "update", "delete"]),
      sourceBillId: z.string().optional().describe("action=create 时必填"),
      refundBillId: z.string().optional().describe("action=update/delete 时必填"),
      money: z.number().positive().optional(),
      time: z.number().int().optional(),
      assetId: z.string().nullable().optional(),
      remark: z.string().optional(),
      tagIds: z.array(z.string()).optional(),
      requestId: z.string().optional(),
      expectedBills: expectedBillsSchema,
    },
    async (args) => {
      const opts = { requestId: args.requestId, expectedBills: args.expectedBills };
      if (args.action === "create") {
        if (!args.sourceBillId || args.money === undefined) throw new Error("create 退款必须提供 sourceBillId 与 money");
        return ok(await engine.createRefund({
          sourceBillId: args.sourceBillId, money: args.money, time: args.time,
          assetId: args.assetId, remark: args.remark, tagIds: args.tagIds,
        }, opts));
      }
      if (!args.refundBillId) throw new Error("update/delete 退款必须提供 refundBillId");
      if (args.action === "update") {
        return ok(await engine.updateRefund(args.refundBillId, {
          money: args.money, time: args.time, assetId: args.assetId, remark: args.remark, tagIds: args.tagIds,
        }, opts));
      }
      return ok(await engine.deleteRefund(args.refundBillId, opts));
    },
  );

  register(
    "manage_reimbursement",
    "报销待报销账单、删除单条报销入账或按源账单取消全部报销",
    {
      action: z.enum(["reimburse", "delete", "cancel"]),
      sourceBillIds: z.array(z.string()).optional().describe("reimburse/cancel 时必填"),
      reimbursementBillId: z.string().optional().describe("delete 时必填"),
      money: z.number().positive().optional().describe("reimburse 时必填"),
      assetId: z.string().nullable().optional(),
      time: z.number().int().optional(),
      remark: z.string().optional(),
      tagIds: z.array(z.string()).optional(),
      confirmReimbursementUpgrade: z.boolean().optional(),
      requestId: z.string().optional(),
      expectedBills: expectedBillsSchema,
    },
    async (args) => {
      const opts = { requestId: args.requestId, expectedBills: args.expectedBills };
      if (args.action === "reimburse") {
        if (!args.sourceBillIds?.length || args.money === undefined) {
          throw new Error("reimburse 必须提供 sourceBillIds 与 money");
        }
        return ok(await engine.reimburseBills({
          sourceBillIds: args.sourceBillIds, money: args.money, assetId: args.assetId,
          time: args.time, remark: args.remark, tagIds: args.tagIds,
          confirmReimbursementUpgrade: args.confirmReimbursementUpgrade,
        }, opts));
      }
      if (args.action === "delete") {
        if (!args.reimbursementBillId) throw new Error("delete 必须提供 reimbursementBillId");
        return ok(await engine.deleteReimbursement(args.reimbursementBillId, opts));
      }
      if (!args.sourceBillIds?.length) throw new Error("cancel 必须提供 sourceBillIds");
      return ok(await engine.cancelReimbursements(args.sourceBillIds, opts));
    },
  );

  register(
    "manage_attachments",
    "上传账单图片（自动回读 CDN 校验像素）或将已核验上传回执关联到账单",
    {
      action: z.enum(["upload", "attach"]),
      imageBase64: z.string().optional().describe("action=upload 时必填，标准 PNG/JPEG Base64"),
      billId: z.string().optional().describe("action=attach 时必填"),
      mode: z.enum(["append", "replace"]).optional().describe("action=attach 时默认 append"),
      uploadRequestIds: z.array(z.string()).min(1).optional().describe("action=attach 时必填"),
      requestId: z.string().optional(),
      expectedBills: expectedBillsSchema,
    },
    async (args) => {
      const opts = { requestId: args.requestId, expectedBills: args.expectedBills };
      if (args.action === "upload") {
        if (!args.imageBase64) throw new Error("upload 必须提供 imageBase64");
        return ok(await engine.uploadBillImage(args.imageBase64, opts));
      }
      if (!args.billId || !args.uploadRequestIds?.length) {
        throw new Error("attach 必须提供 billId 与 uploadRequestIds");
      }
      return ok(await engine.setBillImages({
        billId: args.billId,
        mode: args.mode ?? "append",
        uploadRequestIds: args.uploadRequestIds,
      }, opts));
    },
  );

  register(
    "get_operation_status",
    "查询某次写入 requestId 的持久回执状态，用于异常恢复",
    { requestId: z.string().min(1) },
    async (args) => ok({ operation: engine.getOperationStatus(args.requestId) }),
  );

  return server;
}

export async function startStdioMcp(): Promise<void> {
  const store = new LedgerStore(defaultDbPath());
  const engine = new LedgerEngine({ store });
  const server = createMcpServer(engine);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (import.meta.main) {
  startStdioMcp().catch((error) => {
    console.error(JSON.stringify({ error: toErrorPayload(error) }));
    process.exit(1);
  });
}
