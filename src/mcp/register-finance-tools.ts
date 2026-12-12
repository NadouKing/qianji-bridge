import * as z from "zod/v4";

import { MAX_IMAGE_BYTES } from "../attachments.ts";
import { MAX_BILL_CURSOR_LENGTH } from "../bill-rules.ts";
import {
  boundToolResult,
  destructiveAnnotations,
  readAnnotations,
  writeAnnotations,
  type McpToolDeps,
} from "./helpers.ts";
import {
  billSchema,
  bookIdText,
  catalogCommandSchema,
  expectedVersionSchema,
  moneyUnitDescription,
  nonnegativeMoneySchema,
  positiveIdText,
  positiveMoneySchema,
  repeatScheduleSchema,
} from "./schemas.ts";

/** 注册借贷、分期、周期任务、账单导出、目录对象管理及附件图片工具。 */
export function registerFinanceAndMediaTools(deps: McpToolDeps): void {
  const { server, service } = deps;

  const financeName = z.string().min(1).max(40).describe("自定义名称");
  const financeRemark = z.string().max(500).describe("用途备注");
  const financeDate = z.iso.date().describe("自然日 YYYY-MM-DD");
  const financeTime = z.number().int().nonnegative().describe("Unix 秒");
  const debtPrincipalSchema = nonnegativeMoneySchema.describe(`本金，纯利息还款可为零，${moneyUnitDescription}`);
  const debtCommand = z.discriminatedUnion("action", [
    z.strictObject({
      action: z.literal("create").describe("新建借贷及原生本金账单"),
      name: financeName,
      direction: z.union([
        z.literal("borrowed").describe("借入"),
        z.literal("lent").describe("借出"),
      ]).describe("借贷方向"),
      money: positiveMoneySchema.describe(`本金，${moneyUnitDescription}`),
      bookId: bookIdText,
      cashAssetId: positiveIdText.describe("CNY 资金账户 ID"),
      startDate: financeDate,
      endDate: financeDate.optional(),
      remark: financeRemark,
    }),
    z.strictObject({
      action: z.literal("addPrincipal").describe("追加本金"),
      debtId: positiveIdText.describe("借贷 ID"),
      expectedVersion: expectedVersionSchema,
      cashAssetId: positiveIdText.describe("CNY 资金账户 ID"),
      bookId: bookIdText,
      money: positiveMoneySchema.describe(`本金，${moneyUnitDescription}`),
      time: financeTime,
      remark: financeRemark,
    }),
    z.strictObject({
      action: z.literal("repay").describe("归还或收回本金并单独记录利息"),
      debtId: positiveIdText.describe("借贷 ID"),
      expectedVersion: expectedVersionSchema,
      cashAssetId: positiveIdText.describe("CNY 资金账户 ID"),
      bookId: bookIdText,
      money: debtPrincipalSchema,
      interest: nonnegativeMoneySchema.describe("独立利息主单位"),
      time: financeTime,
      remark: financeRemark,
    }),
    z.strictObject({
      action: z.literal("finish").describe("结清零本金借贷"),
      debtId: positiveIdText.describe("借贷 ID"),
      expectedVersion: expectedVersionSchema,
      endDate: financeDate,
    }),
    z.strictObject({
      action: z.literal("deleteSettled").describe(
        "永久删除已结清本金循环及全部本金账单，服务端退回还款金额并返回资金余额影响，仅支持无利息、无附件、每个资金账户净流动为零的记录",
      ),
      debtId: positiveIdText.describe("借贷 ID"),
      expectedVersion: expectedVersionSchema,
      billIds: z.array(positiveIdText).min(1).max(100).describe(
        "全部关联本金账单 ID，必须同时提供对应 expectedBills 指纹",
      ),
    }),
  ]).describe("原生借贷操作，需持久回执，暂限明确 CNY 资金账户");

  server.registerTool(
    "get_debt_details",
    {
      description: "读取借贷详情及版本指纹",
      inputSchema: z.strictObject({ debtId: positiveIdText.describe("借贷 ID") }),
      outputSchema: z.record(z.string(), z.unknown()).describe("借贷公开字段及版本"),
      annotations: readAnnotations,
    },
    async ({ debtId }, ctx) => boundToolResult(deps, ctx, (accountId) => service.getDebtDetails(accountId, debtId)),
  );

  server.registerTool(
    "manage_debt",
    {
      description: "创建借贷、追加本金、归还本金与利息、结清或按明确账单清单删除已结清本金循环，核验原生关系、历史账单和余额",
      inputSchema: z.strictObject({ command: debtCommand }),
      outputSchema: z.record(z.string(), z.unknown()).describe("已核验借贷详情、版本和账单编号或删除结果"),
      annotations: { ...writeAnnotations, destructiveHint: true },
    },
    async ({ command }, ctx) => boundToolResult(deps, ctx, (accountId) => service.manageDebt(accountId, command)),
  );

  server.registerTool(
    "list_installments",
    {
      description: "直接读取分期目录和版本，不从历史账单猜测当前设置",
      inputSchema: z.strictObject({}).meta({ required: [] }),
      outputSchema: z.object({
        results: z.array(z.record(z.string(), z.unknown())).describe("分期设置、剩余本金费用及版本"),
      }),
      annotations: readAnnotations,
    },
    async (_input, ctx) => boundToolResult(deps, ctx, async (accountId) => ({
      results: await service.listInstallments(accountId),
    })),
  );

  const feeMethod = z.union([
    z.literal("average").describe("平均分配"),
    z.literal("first").describe("首期收取"),
    z.literal("last").describe("末期收取"),
  ]).describe("手续费分配方式");
  const remainder = z.union([
    z.literal("first").describe("首期补余数"),
    z.literal("last").describe("末期补余数"),
  ]).describe("本金和平均手续费的分币余数位置");
  const installmentCommand = z.discriminatedUnion("action", [
    z.strictObject({
      action: z.literal("create").describe("从未来自然日创建原生分期"),
      name: financeName,
      assetId: positiveIdText.describe("独立 CNY 信用账户 ID"),
      bookId: bookIdText,
      categoryId: positiveIdText.describe("该账本的支出分类 ID"),
      money: positiveMoneySchema.describe(`本金，${moneyUnitDescription}`),
      fee: nonnegativeMoneySchema.describe(`全部期数总手续费，${moneyUnitDescription}`),
      periods: z.number().int().min(2).max(120).describe("期数 2 至 120"),
      time: financeTime,
      feeMethod,
      remainder,
      remark: financeRemark,
    }),
    z.strictObject({
      action: z.literal("configure").describe("修改分期统计开关"),
      id: positiveIdText,
      expectedVersion: expectedVersionSchema,
      includeInStatistics: z.boolean().describe("本金计入统计"),
      feeInStatistics: z.boolean().describe("手续费计入统计"),
    }),
    z.strictObject({
      action: z.literal("deleteUnused").describe("删除未生成账单的分期设置"),
      id: positiveIdText,
      expectedVersion: expectedVersionSchema,
    }),
  ]).describe("分期操作，需持久回执，保留历史记录");

  server.registerTool(
    "manage_installment",
    {
      description: "创建未来分期、修改统计开关或删除未执行设置，核验本金费用与余额，未来自动生成需届时复核",
      inputSchema: z.strictObject({ command: installmentCommand }),
      outputSchema: z.record(z.string(), z.unknown()).describe("已核验分期设置及版本或删除结果"),
      annotations: { ...writeAnnotations, destructiveHint: true },
    },
    async ({ command }, ctx) => boundToolResult(deps, ctx, (accountId) => service.manageInstallment(accountId, command)),
  );

  server.registerTool(
    "delete_unused_repeat_task",
    {
      description: "按版本删除尚未生成账单的自有周期设置，保留已有账单和余额",
      inputSchema: z.strictObject({
        taskId: positiveIdText,
        expectedVersion: expectedVersionSchema,
      }),
      outputSchema: z.object({
        deleted: z.boolean().describe("删除已确认"),
        id: positiveIdText,
      }),
      annotations: destructiveAnnotations,
    },
    async ({ taskId, expectedVersion }, ctx) => boundToolResult(
      deps,
      ctx,
      (accountId) => service.deleteUnusedRepeatTask(accountId, taskId, expectedVersion),
    ),
  );

  server.registerTool(
    "export_bills",
    {
      description: "分页导出账单摘要为 CSV 或 JSON 内容，明确返回完整性和续页游标，不写入服务器任意文件路径",
      inputSchema: z.strictObject({
        format: z.union([
          z.literal("csv").describe("适合表格读取，保护公式及长整数 ID"),
          z.literal("json").describe("保留结构化摘要"),
        ]).describe("导出格式"),
        maxRows: z.number().int().min(1).max(10000).optional().default(1000).describe(
          "本次最大行数，可能在完整分页边界提前结束，最多 10000 行",
        ),
        bookId: bookIdText.optional(),
        allBooks: z.boolean().optional().describe("是否导出全部账本，与 bookId 互斥"),
        startTime: z.number().int().nonnegative().optional().describe("起始时间，Unix 秒，包含边界"),
        endTime: z.number().int().nonnegative().optional().describe("结束时间，Unix 秒，包含边界"),
        cursor: z.string().max(MAX_BILL_CURSOR_LENGTH).optional().describe(
          "上次截断返回的续页游标，续页不再传账本或时间筛选",
        ),
      })
        .refine((value) => !(value.allBooks && value.bookId !== undefined), "allBooks 与 bookId 互斥")
        .refine(
          (value) => !value.cursor || [value.bookId, value.allBooks, value.startTime, value.endTime].every((v) => v === undefined),
          "游标与筛选互斥",
        )
        .refine(
          (value) => value.startTime === undefined || value.endTime === undefined || value.startTime <= value.endTime,
          "时间范围无效",
        ),
      outputSchema: z.object({
        format: z.string().describe("输出格式"),
        rowCount: z.number().int().nonnegative().describe("本次实际行数"),
        complete: z.boolean().describe("是否已读到筛选范围末尾"),
        nextCursor: z.string().nullable().describe("未读完时的续页游标"),
        content: z.string().describe("导出内容，含私人账单信息，仅保存到私人目录"),
      }),
      annotations: readAnnotations,
    },
    async (input, ctx) => boundToolResult(deps, ctx, (accountId) => service.exportBills(accountId, input)),
  );

  server.registerTool(
    "create_repeat_task",
    {
      description: "从未来日期创建 CNY 收支、转账、还款或待报销周期任务，支持六种周期，核验可能提前生成的账单及余额",
      inputSchema: z.strictObject({
        type: z.union([
          z.literal(0).describe("支出"),
          z.literal(1).describe("收入"),
          z.literal(2).describe("转账"),
          z.literal(3).describe("信用卡还款"),
          z.literal(5).describe("待报销支出"),
        ]).describe("周期账单类型"),
        bookId: bookIdText,
        fromAssetId: positiveIdText.describe("收支资金账户或转出资产 ID"),
        targetAssetId: positiveIdText.optional().describe("转账或还款的转入资产 ID"),
        categoryId: positiveIdText.optional().describe("普通收支或待报销的分类 ID"),
        money: positiveMoneySchema.describe(`每次主金额，转账包含手续费，${moneyUnitDescription}`),
        fee: nonnegativeMoneySchema.optional().describe(`每次固定手续费，仅转账或还款支持，${moneyUnitDescription}`),
        remark: z.string().max(500).describe("周期备注"),
        startDate: z.iso.date().describe("当前账号时区未来起始日期 YYYY-MM-DD"),
        timeOfDay: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).describe("当前账号时区记账时刻 HH:mm"),
        schedule: repeatScheduleSchema,
      }),
      outputSchema: z.object({
        task: z.record(z.string(), z.unknown()).describe("已核验周期设置、版本与本次观察到的新账单 ID"),
      }),
      annotations: writeAnnotations,
    },
    async (input, ctx) => boundToolResult(deps, ctx, async (accountId) => ({
      task: await service.createRepeatTask(accountId, input),
    })),
  );

  server.registerTool(
    "update_repeat_task",
    {
      description: "按最新版本修改周期金额、费用、备注、时间或频率，保留账户、历史账单和任务关联，核验余额变化",
      inputSchema: z.strictObject({
        taskId: positiveIdText.describe("周期任务 ID"),
        expectedVersion: expectedVersionSchema,
        patch: z.strictObject({
          money: positiveMoneySchema.optional().describe(`新的每次主金额，${moneyUnitDescription}`),
          fee: nonnegativeMoneySchema.optional().describe(`新的固定手续费，${moneyUnitDescription}`),
          remark: z.string().max(500).optional().describe("新周期备注"),
          timeOfDay: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional().describe("新的当前账号时区 HH:mm"),
          schedule: repeatScheduleSchema.optional(),
        }).refine((value) => Object.keys(value).length > 0, "patch 不能为空")
          .meta({ required: [] })
          .describe("只修改明确提供的字段"),
      }),
      outputSchema: z.object({
        task: z.record(z.string(), z.unknown()).describe("已核验周期设置、版本与本次观察到的新账单 ID"),
      }),
      annotations: writeAnnotations,
    },
    async ({ taskId, expectedVersion, patch }, ctx) => boundToolResult(deps, ctx, async (accountId) => ({
      task: await service.updateRepeatTask(accountId, taskId, expectedVersion, patch),
    })),
  );

  server.registerTool(
    "get_catalog_object",
    {
      description: "直接读取账本、资产或标签组及版本指纹，包含空标签组，用于修改前核对",
      inputSchema: z.strictObject({
        kind: z.union([
          z.literal("book").describe("账本"),
          z.literal("asset").describe("资产"),
          z.literal("tagGroup").describe("标签组"),
        ]).describe("对象类型"),
        id: z.string().min(1).max(100).describe("对象原始 ID"),
        includeBalances: z.boolean().optional().default(false).describe("是否返回资产余额，只有明确需要时启用"),
      }),
      outputSchema: z.object({
        object: z.record(z.string(), z.unknown()).describe("公开对象字段"),
        version: expectedVersionSchema,
      }),
      annotations: readAnnotations,
    },
    async ({ kind, id, includeBalances }, ctx) => boundToolResult(
      deps,
      ctx,
      (accountId) => service.getCatalogObject(accountId, kind, id, includeBalances),
    ),
  );

  server.registerTool(
    "manage_catalog_object",
    {
      description: "创建账本或 CNY 现金及信用账户，修改基础资料和显示状态，标签组改名，删除自有空账本或零余额无引用资产，保留余额和已有关系",
      inputSchema: z.strictObject({ command: catalogCommandSchema }),
      outputSchema: z.record(z.string(), z.unknown()).describe("写后核验的公开对象及版本，或已删除对象 ID"),
      annotations: { ...writeAnnotations, destructiveHint: true },
    },
    async ({ command }, ctx) => boundToolResult(deps, ctx, (accountId) => service.manageCatalog(accountId, command)),
  );

  server.registerTool(
    "upload_bill_image",
    {
      description: "上传并核验单帧 PNG 或 JPEG，需启用持久回执，返回存储证明及独立的内容核验结果",
      inputSchema: z.strictObject({
        imageBase64: z.string().min(1).max(Math.ceil(MAX_IMAGE_BYTES / 3) * 4).describe(
          "图片标准 Base64 内容，原文件最多 8 MiB，不接受路径、URL 或 data URL",
        ),
      }),
      outputSchema: z.object({
        image: z.object({
          imageKey: z.string().describe("本账号上传的图片对象键"),
          sha256: z.string().describe("上传文件 SHA256"),
          storageVerified: z.boolean().describe("存储回执哈希是否符合上传内容"),
          fileVerified: z.boolean().describe("CDN 回读字节是否完全一致"),
          pixelsVerified: z.boolean().describe("按图片方向解码后的尺寸及像素是否完全一致"),
        }).describe("上传和回读结果，内容核验失败不代表存储上传失败"),
      }),
      annotations: writeAnnotations,
    },
    async ({ imageBase64 }, ctx) => boundToolResult(deps, ctx, async (accountId) => ({
      image: await service.uploadBillImage(accountId, imageBase64),
    })),
  );

  server.registerTool(
    "set_bill_images",
    {
      description: "按已核验的上传请求关联账单附件，append 保留旧图，replace 显式替换，仅修改附件并回读原账单字段",
      inputSchema: z.strictObject({
        billId: positiveIdText.describe("目标账单 ID"),
        mode: z.union([
          z.literal("append").describe("保留旧图并按顺序追加"),
          z.literal("replace").describe("完整替换附件，空列表清除全部图片"),
        ]).describe("附件修改方式"),
        uploadRequestIds: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)).max(6).describe(
          "本账号已完成内容核验的上传请求号列表，最多 6 张图片",
        ),
      }),
      outputSchema: z.object({ bill: billSchema.describe("附件和其他字段已核验的账单") }),
      annotations: { ...writeAnnotations, destructiveHint: true },
    },
    async (input, ctx) => boundToolResult(deps, ctx, async (accountId) => ({
      bill: await service.setBillImages(accountId, input),
    })),
  );
}
