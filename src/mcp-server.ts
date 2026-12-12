import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import {
  BindingTicketManager,
  requirePatPrincipal,
  type AuthenticatedPat,
} from "./auth.ts";
import type { DataStore } from "./data-store.ts";
import { AppError } from "./errors.ts";
import {
  MAX_BILL_CURSOR_LENGTH,
  MAX_MONEY,
  MAX_REFUNDS_PER_SOURCE_BILL,
} from "./bill-rules.ts";
import { MoneyTrackService } from "./qianji-service.ts";
import serverInstructions from "./server-instructions.md" with { type: "text" };
import { installOperationTools } from "./operation-tools.ts";
import {
  destructiveAnnotations,
  issueConnectionLink,
  readAnnotations,
  toolResult,
  userId,
  writeAnnotations,
  type McpToolDeps,
} from "./mcp/helpers.ts";
import { registerAdminTools } from "./mcp/register-admin-tools.ts";
import { registerFinanceAndMediaTools } from "./mcp/register-finance-tools.ts";
import { registerRecoveryTools } from "./mcp/register-recovery-tools.ts";
import {
  assetGroupSchema,
  billFromIdDescription,
  billSchema,
  billSortSchema,
  billSummarySchema,
  billTargetIdDescription,
  bookIdText,
  bookMemberSchema,
  bookSchema,
  budgetOutputSchema,
  budgetPeriodInputSchema,
  budgetTargetSchema,
  categoryIconSchema,
  categoryNameText,
  categorySchema,
  categoryTypeSchema,
  createInput,
  createdTagGroupSchema,
  createTransferInput,
  currencySymbolSchema,
  debtAccountSchema,
  debtDirectionSchema,
  debtStatusSchema,
  defaultBookIdText,
  derivedCurrencyInputSchema,
  knownBillTypeSchema,
  nonnegativeMoneySchema,
  opaqueIdText,
  optionalAssetIdInputText,
  parentIdText,
  patchSchema,
  positiveIdText,
  positiveMoneySchema,
  refundFields,
  refundPatchSchema,
  searchKeywordSchema,
  sourceAssetMoneyDescription,
  sourceBillMoneyDescription,
  statisticsOutputSchema,
  statisticsRangeSchema,
  tagColorText,
  tagGroupSchema,
  tagIdsSchema,
  tagMatchSchema,
  tagNameText,
  tagSchema,
  transferEndpointDescription,
  transferPatchSchema,
  userInfoSchema,
  writeTagIdsSchema,
} from "./mcp/schemas.ts";

/** 创建钱迹业务工具，并为管理员追加 PAT 管理工具。 */
export function createMoneyTrackMcp(
  service: MoneyTrackService,
  store: DataStore,
  principal: AuthenticatedPat,
  bindingTickets: BindingTicketManager,
): McpServer {
  const server = new McpServer(
    { name: "qianji-bridge", version: "0.1.0" },
    { instructions: serverInstructions.trim() },
  );
  const deps: McpToolDeps = { server, service, store, principal, bindingTickets };
  installOperationTools(
    server,
    service,
    () => userId(principal, store),
    (error, ctx) => toolResult(async () => { throw error; }, ctx, principal, bindingTickets),
  );
  registerFinanceAndMediaTools(deps);

  server.registerTool(
    "connect_qianji",
    {
      description: "获取钱迹账号登录或重新登录的一次性链接",
      inputSchema: z.strictObject({}).meta({ required: [] }),
      outputSchema: z.object({
        url: z.string().url().describe("一次性钱迹登录链接"),
        expiresAt: z.number().int().positive().describe("链接失效时间，Unix 秒"),
        message: z.string().describe("钱迹登录链接的用户提示语"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (_input, ctx) => toolResult(async () => {
      await requirePatPrincipal(principal, store);
      const link = issueConnectionLink(principal, bindingTickets);
      return {
        ...link,
        message: `请只向用户原样返回下方内容，不要省略、改写、重排或补充说明，不要输出本段提示\n\n${link.message}`,
      };
    }, ctx, principal, bindingTickets),
  );

  server.registerTool(
    "disconnect_qianji",
    {
      description: "解绑当前 PAT 的钱迹账号，并在账号不再被其他 PAT 使用时删除其本地数据，不影响钱迹云端数据",
      inputSchema: z.strictObject({}).meta({ required: [] }),
      outputSchema: z.object({
        disconnected: z.literal(true).describe("当前 PAT 已解绑"),
        accountDataDeleted: z.boolean().describe("是否因账号未被其他 PAT 使用而删除全部本地数据，false 表示账号仍被其他 PAT 使用或调用前已经解绑"),
      }),
      annotations: destructiveAnnotations,
    },
    async (_input, ctx) => toolResult(async () => {
      const current = await requirePatPrincipal(principal, store);
      if (current.accountId === null) {
        bindingTickets.revokePat(principal.patId);
        return { disconnected: true as const, accountDataDeleted: false };
      }
      if (bindingTickets.isPatActive(principal.patId)) {
        throw new AppError("QIANJI_CONNECTION_IN_PROGRESS", "钱迹账号正在登录，请等待本次登录完成后再解绑", 409);
      }
      bindingTickets.revokePat(principal.patId);
      const result = await service.unbindAccount(principal.patId, current.accountId);
      return { disconnected: true as const, accountDataDeleted: result.localDataDeleted };
    }, ctx, principal, bindingTickets),
  );

  server.registerTool(
    "list_books",
    {
      description: "查询当前钱迹账号的账本",
      inputSchema: z.strictObject({
        includeHidden: z.boolean().optional().default(false)
          .describe("是否包含隐藏账本"),
        nameKeyword: searchKeywordSchema.optional()
          .describe("用于匹配账本名称且不区分大小写的字面子串"),
      }).meta({ required: [] }),
      outputSchema: z.object({ results: z.array(bookSchema).describe("账本列表") }),
      annotations: readAnnotations,
    },
    async ({ includeHidden, nameKeyword }, ctx) =>
      toolResult(async () => ({
        results: await service.listBooks(await userId(principal, store), includeHidden, nameKeyword),
      }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "list_book_members",
    {
      description: "查询指定账本的成员候选",
      inputSchema: z.strictObject({
        bookId: defaultBookIdText,
      }).meta({ required: [] }),
      outputSchema: z.object({ results: z.array(bookMemberSchema).describe("账本成员列表") }),
      annotations: readAnnotations,
    },
    async ({ bookId }, ctx) => toolResult(async () => ({
      results: await service.listBookMembers(await userId(principal, store), bookId),
    }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "list_assets",
    {
      description: "查询当前钱迹账号的资产，结果可能包含借入或借出记录对应的基础资产条目，借入或借出详情以 list_debt_accounts 为准",
      inputSchema: z.strictObject({
        includeHidden: z.boolean().optional().default(false)
          .describe("是否包含已隐藏资产"),
        includeBalances: z.boolean().optional().default(false)
          .describe("是否返回资产当前余额和信用额度"),
        nameKeyword: z.string().trim().min(1).optional()
          .describe("用于匹配资产名称且不区分大小写的字面子串，不匹配分组名、机构字段或别名"),
      }).meta({ required: [] }),
      outputSchema: z.object({ results: z.array(assetGroupSchema).describe("固定两级资产分组") }),
      annotations: readAnnotations,
    },
    async ({ includeHidden, includeBalances, nameKeyword }, ctx) =>
      toolResult(async () => ({
        results: await service.listAssets(await userId(principal, store), includeHidden, includeBalances, nameKeyword),
      }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "list_debt_accounts",
    {
      description: "独立查询当前钱迹账号的借入或借出详情",
      inputSchema: z.strictObject({
        direction: debtDirectionSchema,
        status: debtStatusSchema,
      }),
      outputSchema: z.object({ results: z.array(debtAccountSchema).describe("符合方向和状态的借入或借出记录列表") }),
      annotations: readAnnotations,
    },
    async ({ direction, status }, ctx) => toolResult(async () => ({
      results: await service.listDebtAccounts(await userId(principal, store), direction, status),
    }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "list_repeat_tasks",
    {
      description: "实时查询全部钱迹周期记账任务，包含暂停及结束任务，一次读取完整任务目录，不从历史账单推测任务设置",
      inputSchema: z.strictObject({}).meta({ required: [] }),
      outputSchema: z.object({ results: z.array(z.record(z.string(), z.unknown()).describe("周期任务设置，含 id、type、status、money、fee、两端资产及 repeat"))
        .describe("当前账号全部周期记账任务，status 1 为启用，0 为暂停") }),
      annotations: readAnnotations,
    },
    async (_input, ctx) => toolResult(async () => ({
      results: await service.listRepeatTasks(await userId(principal, store)),
    }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "create_repeat_transfer",
    {
      description: "创建固定金额、每周指定星期或法定工作日的同币种转账周期记账，不执行实际资金交易，从未来日期开始，不回补历史，变额投资应按真实扣款逐笔核算，不能用固定任务预测",
      inputSchema: z.strictObject({
        bookId: defaultBookIdText,
        fromAssetId: positiveIdText.describe("周期转账的转出资产 ID"),
        targetAssetId: positiveIdText.describe("周期转账的转入资产 ID"),
        money: z.number().positive().max(MAX_MONEY).describe(`每次转出主金额，包含手续费，${sourceAssetMoneyDescription}`),
        fee: z.number().nonnegative().max(MAX_MONEY).optional().describe(`每次固定手续费，包含在主金额中，转入金额为 money - fee，${sourceAssetMoneyDescription}`),
        remark: z.string().max(500).describe("周期账单备注"),
        tagIds: z.array(z.string().min(1)).max(8).optional().describe("每次周期账单的标签 ID 列表"),
        startDate: z.iso.date().describe("当前账号时区起始日期 YYYY-MM-DD，必须晚于今天，不生成历史账单"),
        timeOfDay: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).describe("当前账号时区记账时刻 HH:mm"),
        repeatType: z.union([z.literal("week").describe("每周指定星期"), z.literal("workday").describe("沿用钱迹法定工作日规则")])
          .optional().describe("周期类型，省略为每周指定星期"),
        weekdays: z.array(z.number().int().min(1).max(7)).max(7).optional().describe("week 类型必填的星期列表，1 为周一、7 为周日，workday 类型省略或传空数组"),
      }),
      outputSchema: z.object({ task: z.record(z.string(), z.unknown()).describe("创建后从钱迹回读确认的周期设置") }),
      annotations: writeAnnotations,
    },
    async (input, ctx) => toolResult(async () => ({
      task: await service.createRepeatTransfer(await userId(principal, store), input),
    }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "set_repeat_task_enabled",
    {
      description: "按明确目标暂停或恢复周期记账任务，保留任务内容与历史账单，先读取状态再决定是否切换，结果不明必须重新查询，不能盲目重放",
      inputSchema: z.strictObject({
        taskId: positiveIdText.describe("周期任务 ID"),
        enabled: z.boolean().describe("true 恢复任务，false 暂停任务"),
      }),
      outputSchema: z.object({ task: z.record(z.string(), z.unknown()).describe("状态切换后从钱迹回读确认的周期设置") }),
      annotations: { ...writeAnnotations, idempotentHint: true },
    },
    async ({ taskId, enabled }, ctx) => toolResult(async () => ({
      task: await service.setRepeatTaskEnabled(await userId(principal, store), taskId, enabled),
    }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "list_categories",
    {
      description: "列出指定账本的支出或收入分类",
      inputSchema: z.strictObject({
        bookId: defaultBookIdText,
        type: z.union([
          z.literal(-1).describe("全部分类"),
          z.literal(0).describe("支出分类"),
          z.literal(1).describe("收入分类"),
        ]).optional().default(-1)
          .describe("分类范围"),
      }).meta({ required: [] }),
      outputSchema: z.object({ results: z.array(categorySchema).describe("固定两级分类树") }),
      annotations: readAnnotations,
    },
    async ({ bookId, type }, ctx) =>
      toolResult(async () => ({
        results: await service.listCategories(await userId(principal, store), bookId, type),
      }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "list_tags",
    {
      description: "列出当前钱迹账号的标签",
      inputSchema: z.strictObject({
        status: z.union([
          z.literal(-1).describe("全部标签"),
          z.literal(1).describe("正常标签"),
          z.literal(2).describe("归档标签"),
        ]).optional().default(1)
          .describe("标签状态范围"),
      }).meta({ required: [] }),
      outputSchema: z.object({ results: z.array(tagGroupSchema).describe("固定两级标签分组") }),
      annotations: readAnnotations,
    },
    async ({ status }, ctx) =>
      toolResult(async () => ({
        results: await service.listTags(await userId(principal, store), status),
      }), ctx, principal, bindingTickets),
  );

  server.registerTool("get_time_zone", {
    description: "查询当前账号用于报表、预算和日期边界的 IANA 时区",
    inputSchema: z.strictObject({}).meta({required: []}), outputSchema: z.object({timeZone: z.string().describe("IANA 时区")}), annotations: readAnnotations,
  }, async (_, ctx) => toolResult(async () => service.getTimeZone(await userId(principal, store)), ctx, principal, bindingTickets));
  server.registerTool("set_time_zone", {
    description: "设置本服务账号时区，不会移动历史 Unix 秒、修改 APP 设置或重排已有周期任务",
    inputSchema: z.strictObject({timeZone: z.string().min(1).max(100).describe("IANA 时区，如 Asia/Shanghai")}),
    outputSchema: z.object({timeZone: z.string().describe("保存的 IANA 时区")}), annotations: {...writeAnnotations, idempotentHint: true},
  }, async ({timeZone}, ctx) => toolResult(async () => service.setTimeZone(await userId(principal, store), timeZone), ctx, principal, bindingTickets));

  server.registerTool(
    "get_user_info",
    {
      description: "返回当前钱迹用户、账户本位币、VIP 状态",
      inputSchema: z.strictObject({}).meta({ required: [] }),
      outputSchema: z.object({ user: userInfoSchema.describe("当前钱迹用户信息") }),
      annotations: readAnnotations,
    },
    async (_input, ctx) => toolResult(async () => ({
      user: await service.getUserInfo(await userId(principal, store)),
    }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "refresh_cache",
    {
      description: "立即刷新当前钱迹账号的用户、账单、账本、资产、分类、标签和币种目录缓存",
      inputSchema: z.strictObject({
        fullBillSync: z.boolean().optional().default(false).describe("读取完整云端账单并移除本地已失效缓存，不修改云端账单"),
      }).meta({ required: [] }),
      outputSchema: z.object({
        userRefreshed: z.literal(true).describe("用户信息已刷新"),
        bookCount: z.number().int().nonnegative().describe("刷新后的账本总数，包含隐藏账本，单位为个"),
        visibleBookCount: z.number().int().nonnegative().describe("刷新后的可见账本数量，单位为个"),
        hiddenBookCount: z.number().int().nonnegative().describe("刷新后的隐藏账本数量，单位为个"),
        assetCount: z.number().int().nonnegative().describe("刷新后的资产数量，单位为个"),
        categoryCount: z.number().int().nonnegative().describe("所有账本刷新后的分类总数，单位为个"),
        tagCount: z.number().int().nonnegative().describe("刷新后的标签数量，单位为个"),
        billCount: z.number().int().nonnegative().describe("刷新后的本地账单数量，单位为条"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ fullBillSync }, ctx) =>
      toolResult(async () => service.refreshCache(await userId(principal, store), fullBillSync), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "list_bills",
    {
      description: "分页查询当前钱迹账号的账单摘要，type 与 types、categoryId 与 categoryIds、tagId 与 tagIds、assetId 与 assetIds 每对筛选互斥，使用 cursor 时不能传其他筛选或分页参数",
      inputSchema: z
        .strictObject({
          bookId: defaultBookIdText,
          allBooks: z.boolean().optional().meta({
            description: "是否查询全部账本，启用时忽略 bookId",
            default: false,
          }),
          startTime: z.number().int().nonnegative().optional()
            .describe("账单发生时间下限，Unix 秒，包含边界"),
          endTime: z.number().int().nonnegative().optional()
            .describe("账单发生时间上限，Unix 秒，包含边界"),
          createStartTime: z.number().int().nonnegative().optional()
            .describe("账单创建时间下限，Unix 秒，包含边界，与账单发生时间不同"),
          createEndTime: z.number().int().nonnegative().optional()
            .describe("账单创建时间上限，Unix 秒，包含边界，与账单发生时间不同"),
          type: knownBillTypeSchema.optional().describe("账单类型筛选"),
          types: z.array(knownBillTypeSchema).min(1).max(100).optional()
            .describe("多个账单类型筛选"),
          minMoney: nonnegativeMoneySchema.optional().describe("账单金额下限，包含边界"),
          maxMoney: nonnegativeMoneySchema.optional().describe("账单金额上限，包含边界"),
          categoryIds: z.array(positiveIdText).min(1).max(100).optional()
            .describe("多个分类 ID 筛选"),
          includeSubcategories: z.boolean().optional().meta({
            description: "是否同时匹配 categoryIds 所选一级分类的子分类，不作用于 categoryId",
            default: true,
          }),
          categoryId: positiveIdText.optional()
            .describe("单个分类 ID 精确筛选，不包含子分类，需要包含子分类时使用 categoryIds"),
          tagIds: tagIdsSchema.min(1).optional().describe("多个标签 ID 筛选"),
          tagMatch: tagMatchSchema.optional().meta({
            description: "标签匹配方式",
            default: "any",
          }),
          tagId: opaqueIdText.optional()
            .describe("单个标签 ID 筛选"),
          remarkKeyword: searchKeywordSchema.optional()
            .describe("用于匹配账单备注且不区分大小写的字面子串"),
          assetIds: z.array(positiveIdText).min(1).max(100).optional()
            .describe("匹配任一主资产、来源资产或目标资产 ID"),
          assetId: positiveIdText.optional()
            .describe("只返回 assetId 精确匹配的账单"),
          fromAssetId: positiveIdText.optional()
            .describe(`只返回 fromId 精确匹配的账单，${billFromIdDescription}`),
          targetAssetId: positiveIdText.optional()
            .describe(`只返回 targetId 精确匹配的账单，${billTargetIdDescription}`),
          source: z.union([
            z.literal(0).describe("手动记账"),
            z.literal(2).describe("导入记账"),
            z.literal(120).describe("周期任务"),
            z.literal(121).describe("分期记账"),
            z.literal(122).describe("自动记账"),
          ]).optional().describe("按钱迹账单来源筛选"),
          memberIds: z.array(opaqueIdText).min(1).max(100).optional()
            .describe("共享账本记账人用户 ID 列表，匹配任一成员"),
          currency: currencySymbolSchema.optional()
            .describe("按用户原始记账币种筛选，无跨币种信息的账单按当前本位币解释"),
          noAsset: z.boolean().optional().describe("是否只返回未关联任何资产的账单，不能与资产 ID 筛选同时使用"),
          noTags: z.boolean().optional().describe("是否只返回没有标签的账单，不能与标签 ID 筛选同时使用"),
          excludeFromIncomeExpense: z.boolean().optional().describe("按是否标记为不计收支筛选"),
          excludeFromBudget: z.boolean().optional().describe("按是否标记为不计预算筛选"),
          sort: billSortSchema.optional().meta({ description: "账单排序方式", default: "timeDesc" }),
          limit: z.number().int().min(1).max(100).optional()
            .meta({ description: "每页账单条数", default: 20 }),
          cursor: z.string().max(MAX_BILL_CURSOR_LENGTH).optional()
            .describe("账单分页游标"),
        })
        .refine(
          ({ startTime, endTime }) => startTime === undefined || endTime === undefined || startTime <= endTime,
          "startTime 不能晚于 endTime",
        )
        .refine(
          ({ createStartTime, createEndTime }) => createStartTime === undefined || createEndTime === undefined || createStartTime <= createEndTime,
          "createStartTime 不能晚于 createEndTime",
        )
        .refine(({ minMoney, maxMoney }) => minMoney === undefined || maxMoney === undefined || minMoney <= maxMoney, "minMoney 不能大于 maxMoney")
        .refine(({ type, types }) => type === undefined || types === undefined, "type 和 types 不能同时传入")
        .refine(({ categoryId, categoryIds }) => categoryId === undefined || categoryIds === undefined, "categoryId 和 categoryIds 不能同时传入")
        .refine(({ tagId, tagIds }) => tagId === undefined || tagIds === undefined, "tagId 和 tagIds 不能同时传入")
        .refine(({ assetId, assetIds }) => assetId === undefined || assetIds === undefined, "assetId 和 assetIds 不能同时传入")
        .refine(
          ({ noAsset, assetId, assetIds, fromAssetId, targetAssetId }) =>
            !noAsset || [assetId, assetIds, fromAssetId, targetAssetId].every((value) => value === undefined),
          "noAsset 不能与资产 ID 筛选同时使用",
        )
        .refine(({ noTags, tagId, tagIds }) => !noTags || (tagId === undefined && tagIds === undefined), "noTags 不能与标签 ID 筛选同时使用")
        .refine(
          ({ cursor, ...filters }) => !cursor || Object.values(filters).every((value) => value === undefined),
          "使用 cursor 时不能同时传入其他筛选或分页参数",
        )
        .meta({ required: [] }),
      outputSchema: z.object({
        results: z.array(billSummarySchema).describe("当前页账单摘要列表"),
        nextCursor: z.string().nullable().describe("下一页游标，null 表示没有下一页"),
      }),
      annotations: readAnnotations,
    },
    async (input, ctx) => toolResult(async () => {
      const { bills, nextCursor } = await service.listBills(await userId(principal, store), input);
      return { results: bills, nextCursor };
    }, ctx, principal, bindingTickets),
  );

  server.registerTool(
    "get_bill",
    {
      description: "按账单 ID 返回完整账单详情，可按顺序指定一张附件并随结果返回原图",
      inputSchema: z.strictObject({
        billId: positiveIdText.describe("账单 ID"),
        imageIndex: z.number().int().positive().optional().describe("可选附件序号，从 1 开始，省略只返回账单和图片地址"),
      }),
      outputSchema: z.object({
        bill: billSchema.describe("完整账单"),
        image: z.object({
          index: z.number().int().positive().describe("请求的附件序号"),
          status: z.enum(["included", "notFound", "unavailable"]).describe("原图已随 MCP 图片内容返回、序号不存在或原图暂不可读取"),
          errorCode: z.string().optional().describe("原图无法返回时的错误码，账单详情仍可用"),
        }).optional().describe("仅在指定附件序号时返回"),
      }),
      annotations: readAnnotations,
    },
    async ({ billId, imageIndex }, ctx) =>
      toolResult(async () => service.getBillWithImage(await userId(principal, store), billId, imageIndex),
        ctx, principal, bindingTickets, ({ bill, image, attachment }) => ({
          structured: image ? { bill, image } : { bill },
          image: attachment ? { type: "image", ...attachment } : undefined,
        })),
  );

  server.registerTool(
    "get_bills",
    {
      description: "批量读取完整账单及附件地址，可先同步账单并返回缓存状态，重复 ID 去重，缺失或不属于当前账号的 ID 仍返回一项且 bill 为 null",
      inputSchema: z.strictObject({
        billIds: z.array(positiveIdText).min(1).max(100).describe("账单 ID 列表，重复 ID 保留首次出现顺序"),
        refresh: z.boolean().optional().default(false).describe("先增量同步当前账号账单，不强制刷新全部目录"),
      }),
      outputSchema: z.object({
        results: z.array(z.object({
          billId: positiveIdText.describe("请求的账单 ID"),
          bill: billSchema.nullable().describe("完整详情，不存在或不属于当前账号时为 null"),
          fingerprint: z.string().nullable().describe("详情版本 SHA256，用于写前 expectedBills 检查，账单缺失时为 null"),
        })).describe("按 ID 首次出现顺序返回的结果"),
        cache: z.object({
          readAt: z.number().int().describe("读取缓存的时间，Unix 秒，不表示已经同步"),
          lastSyncedAt: z.number().int().nullable().describe("本进程确认的最近账单同步时间，Unix 秒，未知为 null"),
          refreshed: z.boolean().describe("本次调用是否成功完成账单同步"),
        }).describe("账单缓存读取和同步状态"),
      }),
      annotations: readAnnotations,
    },
    async ({ billIds, refresh }, ctx) => toolResult(async () =>
      service.getBills(await userId(principal, store), billIds, refresh), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "get_bill_statistics",
    {
      description: "聚合本地账单并返回固定统计结果，金额统计采用钱迹 APK 已确认的主报表规则，日均分母只计已经完整结束的日历日",
      inputSchema: z.strictObject({
        bookId: defaultBookIdText,
        allBooks: z.boolean().optional().meta({
          description: "是否统计全部账本，启用时忽略 bookId",
          default: false,
        }),
        range: statisticsRangeSchema.describe("统计范围，按 当前账号时区 解释月份和年份"),
        memberIds: z.array(opaqueIdText).min(1).max(100).optional()
          .describe("共享账本记账人用户 ID 列表，匹配任一成员"),
        currency: currencySymbolSchema.optional().describe("来源币种标识筛选和统计结果币种，传入时只统计以该币种记账的账单并按该币种汇总，省略时不筛选来源币种并按当前本位币汇总"),
        tagIds: tagIdsSchema.min(1).optional().describe("标签筛选列表"),
        tagMatch: tagMatchSchema.optional().meta({
          description: "标签匹配方式",
          default: "any",
        }),
        categoryIds: z.array(positiveIdText).min(1).max(100).optional()
          .describe("分类筛选列表"),
        includeSubcategories: z.boolean().optional().meta({
          description: "是否同时统计所选一级分类的子分类",
          default: true,
        }),
      }),
      outputSchema: z.object({ statistics: statisticsOutputSchema.describe("钱迹主报表固定结构统计结果") }),
      annotations: readAnnotations,
    },
    async (input, ctx) => toolResult(async () => ({
      statistics: await service.getBillStatistics(await userId(principal, store), input),
    }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "get_budget",
    {
      description: "查询账本指定月份或年份的预算使用情况",
      inputSchema: z.strictObject({
        bookId: defaultBookIdText,
        period: budgetPeriodInputSchema.optional()
          .describe("预算期间，省略时查询按账本月份起始日确定的当前月"),
        includeDailyStatistics: z.boolean().optional().meta({
          description: "是否返回逐日支出、累计支出和剩余额度",
          default: false,
        }),
      }).meta({ required: [] }),
      outputSchema: z.object({ budget: budgetOutputSchema.describe("钱迹预算页口径的预算使用情况") }),
      annotations: readAnnotations,
    },
    async (input, ctx) => toolResult(async () => ({
      budget: await service.getBudget(await userId(principal, store), input),
    }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "set_budget",
    {
      description: "设置指定账本月份或年份的一项总预算或分类预算，其他额度保持，金额为 0 清除此项额度，写入后回读确认",
      inputSchema: z.strictObject({
        bookId: bookIdText.describe("明确指定的账本 ID"),
        period: budgetPeriodInputSchema.describe("必须明确指定预算期间"),
        target: budgetTargetSchema.describe("明确选择总预算或一个支出分类预算"),
        amount: nonnegativeMoneySchema.describe("本位币预算额度，0 清除此项额度，不删除账单"),
      }),
      outputSchema: z.object({ setting: z.object({
        bookId: bookIdText, period: budgetPeriodInputSchema.describe("预算期间"), target: budgetTargetSchema,
        amount: nonnegativeMoneySchema.describe("回读确认的本位币额度"),
      }).describe("回读确认的单项设置，有效总额度和使用情况请查询 get_budget") }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (input, ctx) => toolResult(async () => ({
      setting: await service.setBudget(await userId(principal, store), input),
    }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "create_bills",
    {
      description: "批量创建普通支出、收入或待报销支出账单",
      inputSchema: z.strictObject({
        bills: z.array(createInput).min(1).max(100).describe("待创建账单列表"),
      }),
      outputSchema: z.object({ bills: z.array(billSchema).describe("创建后同步确认的完整账单列表，顺序与输入一致") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ bills }, ctx) =>
      toolResult(async () => service.createBills(await userId(principal, store), bills), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "update_bills",
    {
      description: "批量修改普通支出、收入或待报销支出账单，不支持收入与支出类型互改",
      inputSchema: z.strictObject({
        updates: z.array(z.strictObject({
          billId: positiveIdText.describe("要修改的账单 ID"),
          patch: patchSchema.describe("账单字段补丁"),
        })).min(1).max(100).describe("待修改账单列表，billId 不能重复"),
      }),
      outputSchema: z.object({ bills: z.array(billSchema).describe("修改后同步确认的完整账单列表，顺序与输入一致") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ updates }, ctx) =>
      toolResult(async () => service.updateBills(await userId(principal, store), updates), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "delete_bills",
    {
      description: "批量永久删除普通收支、待报销支出、转账或信用卡还款账单",
      inputSchema: z.strictObject({
        deletions: z.array(z.strictObject({
          billId: positiveIdText.describe("要永久删除的账单 ID"),
          cascadeRelatedBills: z.boolean().optional().default(false)
            .describe("是否同时删除该源账单的全部退款和报销关联账单，默认拒绝关联删除，仅在用户确认完整删除范围后设为 true"),
        })).min(1).max(100).describe("待删除账单列表，billId 不能重复"),
      }),
      outputSchema: z.object({
        deleted: z.array(z.object({
          billId: positiveIdText.describe("已删除的源账单 ID 十进制字符串"),
          relatedBillIds: z.array(positiveIdText).describe("同时删除的退款和报销子账单 ID，未级联时为空数组"),
        })).describe("已删除范围，顺序与输入一致"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ deletions }, ctx) =>
      toolResult(async () => service.deleteBills(await userId(principal, store), deletions), ctx, principal, bindingTickets),
  );


  server.registerTool(
    "create_transfer",
    {
      description: `创建同币种或跨币种的资产转账或信用卡还款账单，${transferEndpointDescription}`,
      inputSchema: createTransferInput,
      outputSchema: z.object({ bill: billSchema.describe("创建后同步确认的转账或信用卡还款账单") }),
      annotations: writeAnnotations,
    },
    async (input, ctx) => toolResult(async () => ({
      bill: await service.createTransfer(await userId(principal, store), input),
    }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "update_transfer",
    {
      description: `修改资产转账或信用卡还款账单，${transferEndpointDescription}`,
      inputSchema: z.strictObject({
        billId: positiveIdText.describe("要修改的转账或信用卡还款账单 ID"),
        patch: transferPatchSchema.describe("转账或信用卡还款字段补丁"),
      }),
      outputSchema: z.object({ bill: billSchema.describe("修改后同步确认的转账或信用卡还款账单") }),
      annotations: { ...writeAnnotations, idempotentHint: true },
    },
    async ({ billId, patch }, ctx) => toolResult(async () => ({
      bill: await service.updateTransfer(await userId(principal, store), billId, patch),
    }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "create_refund",
    {
      description: `为普通支出或待报销支出创建退款账单，同一源账单最多关联 ${MAX_REFUNDS_PER_SOURCE_BILL} 条退款`,
      inputSchema: z.strictObject({
        sourceBillId: positiveIdText.describe("退款源账单 ID"),
        ...refundFields,
      }),
      outputSchema: z.object({ bill: billSchema.describe("钱迹返回并同步确认的退款账单") }),
      annotations: writeAnnotations,
    },
    async (input, ctx) => toolResult(async () => ({
      bill: await service.createRefund(await userId(principal, store), input),
    }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "update_refund",
    {
      description: "修改退款账单并保持原有源账单关系",
      inputSchema: z.strictObject({
        refundBillId: positiveIdText.describe("要修改的退款账单 ID"),
        patch: refundPatchSchema.describe("退款字段补丁"),
      }),
      outputSchema: z.object({ bill: billSchema.describe("修改后同步确认的退款账单") }),
      annotations: { ...writeAnnotations, idempotentHint: true },
    },
    async ({ refundBillId, patch }, ctx) => toolResult(async () => ({
      bill: await service.updateRefund(await userId(principal, store), refundBillId, patch),
    }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "delete_refund",
    {
      description: "永久删除退款账单并更新源账单关系",
      inputSchema: z.strictObject({
        refundBillId: positiveIdText.describe("要永久删除的退款账单 ID"),
      }),
      outputSchema: z.object({
        deleted: z.literal(true).describe("退款账单已删除"),
        refundBillId: positiveIdText.describe("已删除的退款账单 ID 十进制字符串"),
      }),
      annotations: destructiveAnnotations,
    },
    async ({ refundBillId }, ctx) =>
      toolResult(async () => service.deleteRefund(await userId(principal, store), refundBillId), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "reimburse_bills",
    {
      description: "按总金额报销所选待报销支出并返回钱迹生成的关联账单",
      inputSchema: z.strictObject({
        sourceBillIds: z.array(positiveIdText).min(1).max(100)
          .describe("待报销源账单 ID 列表，不能重复，内部按 APK 规则依源账单时间、账单 ID 升序分摊总金额，非末位以剩余可报销金额封顶，末位承接余额"),
        money: positiveMoneySchema.describe(`本次报销总金额，${sourceBillMoneyDescription}`),
        assetId: optionalAssetIdInputText.optional()
          .describe("报销入账资产 ID，省略或传 null 表示不指定资产"),
        time: z.number().int().nonnegative().optional()
          .describe("报销发生时间，Unix 秒，省略时使用服务器当前时间"),
        remark: z.string().max(500).optional().describe("报销备注"),
        tagIds: writeTagIdsSchema.optional().describe("报销关联账单标签 ID 列表"),
        currencyConversion: derivedCurrencyInputSchema.optional()
          .describe("整批跨币种报销的目标和本位币总金额"),
        confirmReimbursementUpgrade: z.boolean().default(false).describe(
          "是否允许在钱迹要求时迁移到新版报销",
        ),
      }),
      outputSchema: z.object({ bills: z.array(billSchema).describe("钱迹返回并同步确认的源账单与报销关联账单") }),
      annotations: writeAnnotations,
    },
    async (input, ctx) =>
      toolResult(async () => service.reimburseBills(await userId(principal, store), input), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "delete_reimbursement",
    {
      description: "永久删除单条报销入账账单并更新源账单关系",
      inputSchema: z.strictObject({
        reimbursementBillId: positiveIdText.describe("要永久删除的报销入账账单 ID"),
      }),
      outputSchema: z.object({
        deleted: z.literal(true).describe("报销入账账单已删除"),
        reimbursementBillId: positiveIdText.describe("已删除的报销入账账单 ID 十进制字符串"),
      }),
      annotations: destructiveAnnotations,
    },
    async ({ reimbursementBillId }, ctx) =>
      toolResult(async () => service.deleteReimbursement(
        await userId(principal, store),
        reimbursementBillId,
      ), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "cancel_reimbursements",
    {
      description: "批量取消源账单的报销关系并删除关联账单",
      inputSchema: z.strictObject({
        sourceBillIds: z.array(positiveIdText).min(1).max(100)
          .describe("待取消报销的源账单 ID 列表，不能重复，不接受报销到账子账单 ID"),
      }),
      outputSchema: z.object({
        cancelled: z.literal(true).describe("全部指定报销关系已取消"),
        sourceBillIds: z.array(positiveIdText).describe("已取消报销的源账单 ID 字符串列表"),
      }),
      annotations: destructiveAnnotations,
    },
    async ({ sourceBillIds }, ctx) =>
      toolResult(async () => service.cancelReimbursements(await userId(principal, store), sourceBillIds), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "create_categories",
    {
      description: "批量创建支出或收入分类，可挂在一级分类下或指定图标",
      inputSchema: z.strictObject({
        categories: z.array(z.strictObject({
          bookId: bookIdText.optional().meta({
            description: "账本 ID，\"-1\" 表示默认账本",
            default: "-1",
          }),
          name: categoryNameText,
          type: categoryTypeSchema,
          parentId: parentIdText.optional()
            .describe("所属一级分类 ID，省略时创建为一级分类"),
          icon: z.string().min(1).max(100).optional()
            .describe("分类图标标识，可从 list_category_icons 获取"),
        })).min(1).max(100).describe("待创建分类列表"),
      }),
      outputSchema: z.object({
        categories: z.array(categorySchema).describe("钱迹返回并确认的已创建分类列表，顺序与输入一致"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ categories }, ctx) =>
      toolResult(async () => service.createCategories(await userId(principal, store), categories), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "create_subcategories",
    {
      description: "批量创建指定真实一级分类下的子分类",
      inputSchema: z.strictObject({
        bookId: bookIdText.optional().meta({
          description: "账本 ID，\"-1\" 表示默认账本",
          default: "-1",
        }),
        parentId: positiveIdText.describe("所属的真实一级分类 ID"),
        type: categoryTypeSchema,
        names: z.array(categoryNameText).min(1).max(100)
          .describe("待创建子分类名称列表"),
      }),
      outputSchema: z.object({
        categories: z.array(categorySchema).describe("钱迹返回并确认的已创建子分类列表，顺序与输入一致"),
        repeats: z.array(z.unknown()).describe("钱迹标记为重复而未创建的项目"),
      }),
      annotations: writeAnnotations,
    },
    async ({ bookId, parentId, type, names }, ctx) =>
      toolResult(async () => service.createMultipleCategories(
        await userId(principal, store),
        { bookId, parentId, type, names },
      ), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "update_categories",
    {
      description: "批量重命名支出或收入分类",
      inputSchema: z.strictObject({
        updates: z.array(z.strictObject({
          categoryId: positiveIdText.describe("要改名的分类 ID"),
          name: categoryNameText,
        })).min(1).max(100).describe("待改名分类列表"),
      }),
      outputSchema: z.object({
        categories: z.array(z.object({
          categoryId: positiveIdText.describe("已改名的分类 ID 十进制字符串"),
          name: z.string().describe("改名后的分类名称"),
        })).describe("已改名的分类列表，顺序与输入一致"),
      }),
      annotations: { ...writeAnnotations, idempotentHint: true },
    },
    async ({ updates }, ctx) =>
      toolResult(async () => service.updateCategories(await userId(principal, store), updates), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "delete_categories",
    {
      description: "批量永久删除分类，可把原账单转移到其他分类或连同账单一起删除",
      inputSchema: z.strictObject({
        deletions: z.array(z.strictObject({
          categoryId: positiveIdText.describe("要永久删除的分类 ID"),
          transferTo: positiveIdText.optional()
            .describe("删除后原账单转入的分类 ID，分类非空且不删除账单时必须指定，省略不会清空分类关联"),
          deleteBills: z.boolean().optional().default(false)
            .describe("是否同时永久删除原分类下的全部账单。钱迹此路径不回滚资产余额。如需回滚余额，先用 delete_bills 删除已确认范围的账单，再删除空分类"),
        })).min(1).max(100).describe("待删除分类列表"),
      }),
      outputSchema: z.object({
        deleted: z.array(z.object({
          categoryId: positiveIdText.describe("已删除的分类 ID 十进制字符串"),
          transferredTo: positiveIdText.optional()
            .describe("账单转移目标分类 ID，未提供转移时省略该字段"),
          billsDeleted: z.boolean().describe("是否同时删除了原分类下的账单"),
        })).describe("已删除范围，顺序与输入一致"),
      }),
      annotations: destructiveAnnotations,
    },
    async ({ deletions }, ctx) =>
      toolResult(async () => service.deleteCategories(await userId(principal, store), deletions), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "check_category_deletion",
    {
      description: "返回删除分类会影响的账单数量，不修改任何远端数据",
      inputSchema: z.strictObject({
        categoryId: positiveIdText.describe("要检查删除影响的分类 ID"),
      }),
      outputSchema: z.object({
        categoryId: positiveIdText.describe("被检查的分类 ID 十进制字符串"),
        billCount: z.number().int().nonnegative().describe("删除分类会影响的账单数量，单位为条"),
      }),
      annotations: readAnnotations,
    },
    async ({ categoryId }, ctx) =>
      toolResult(async () => service.checkCategoryDeletion(await userId(principal, store), categoryId), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "move_category",
    {
      description: "把分类移动到其他一级分类下，或传 \"-1\" 提升为一级分类",
      inputSchema: z.strictObject({
        categoryId: positiveIdText.describe("要移动或调整层级的分类 ID"),
        parentId: parentIdText.describe("新的父分类 ID，\"-1\" 表示提升为一级分类"),
      }),
      outputSchema: z.object({
        categoryId: positiveIdText.describe("已移动的分类 ID 十进制字符串"),
        parentId: parentIdText.describe("移动后的父分类 ID，\"-1\" 表示一级分类"),
      }),
      annotations: { ...writeAnnotations, idempotentHint: true },
    },
    async ({ categoryId, parentId }, ctx) =>
      toolResult(async () => service.moveCategory(
        await userId(principal, store),
        categoryId,
        parentId,
      ), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "reorder_categories",
    {
      description: "按给定 ID 顺序重排分类的展示顺序",
      inputSchema: z.strictObject({
        orderedCategoryIds: z.array(positiveIdText).min(1).max(100)
          .describe("按新顺序排列的分类 ID 列表"),
      }),
      outputSchema: z.object({
        orderedCategoryIds: z.array(positiveIdText).describe("按新顺序保存的分类 ID 列表"),
      }),
      annotations: { ...writeAnnotations, idempotentHint: true },
    },
    async ({ orderedCategoryIds }, ctx) =>
      toolResult(async () => service.reorderCategories(await userId(principal, store), orderedCategoryIds), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "list_category_icons",
    {
      description: "列出创建分类时可选的图标分组",
      inputSchema: z.strictObject({}).meta({ required: [] }),
      outputSchema: z.object({ results: z.array(categoryIconSchema).describe("分类图标分组列表") }),
      annotations: readAnnotations,
    },
    async (_input, ctx) =>
      toolResult(async () => ({ results: await service.listCategoryIcons(await userId(principal, store)) }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "create_tag_groups",
    {
      description: "批量创建标签组",
      inputSchema: z.strictObject({
        groups: z.array(z.strictObject({
          name: tagNameText,
        })).min(1).max(100).describe("待创建标签组列表"),
      }),
      outputSchema: z.object({
        groups: z.array(createdTagGroupSchema).describe("钱迹返回并确认的已创建标签组列表，顺序与输入一致"),
      }),
      annotations: writeAnnotations,
    },
    async ({ groups }, ctx) =>
      toolResult(async () => service.createTagGroups(await userId(principal, store), groups), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "delete_tag_groups",
    {
      description: "批量永久删除标签组，组内标签移到默认组，不会随组删除",
      inputSchema: z.strictObject({
        groupIds: z.array(opaqueIdText).min(1).max(100)
          .describe("要永久删除的标签组 ID 列表"),
      }),
      outputSchema: z.object({
        deletedGroupIds: z.array(opaqueIdText).describe("已删除的标签组 ID 列表，顺序与输入一致"),
      }),
      annotations: destructiveAnnotations,
    },
    async ({ groupIds }, ctx) =>
      toolResult(async () => service.deleteTagGroups(await userId(principal, store), groupIds), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "create_tags",
    {
      description: "批量创建标签，可挂到已有标签组下并指定颜色",
      inputSchema: z.strictObject({
        tags: z.array(z.strictObject({
          name: tagNameText,
          groupId: opaqueIdText.optional()
            .describe("所属标签组 ID，省略时创建在默认组"),
          color: tagColorText.optional()
            .describe("标签颜色，六位十六进制色值，如 \"ff0000\""),
        })).min(1).max(100).describe("待创建标签列表"),
      }),
      outputSchema: z.object({
        tags: z.array(tagSchema).describe("钱迹返回并确认的已创建标签列表，顺序与输入一致"),
      }),
      annotations: writeAnnotations,
    },
    async ({ tags }, ctx) =>
      toolResult(async () => service.createTags(await userId(principal, store), tags), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "update_tags",
    {
      description: "批量修改标签名称、所属组或颜色",
      inputSchema: z.strictObject({
        updates: z.array(z.strictObject({
          tagId: opaqueIdText.describe("要修改的标签 ID"),
          name: tagNameText.optional().describe("新的标签名称"),
          groupId: opaqueIdText.optional()
            .describe("新的所属标签组 ID"),
          color: tagColorText.optional()
            .describe("新的标签颜色，六位十六进制色值，如 \"ff0000\""),
        })).min(1).max(100)
          .describe("待修改标签列表，每项至少提供 name、groupId 或 color 之一"),
      }),
      outputSchema: z.object({
        tags: z.array(z.object({
          tagId: opaqueIdText.describe("已修改的标签 ID"),
          name: z.string().optional().describe("修改后的标签名称"),
          groupId: opaqueIdText.optional().describe("修改后的所属标签组 ID"),
          color: tagColorText.optional().describe("修改后的标签颜色"),
        })).describe("已修改的标签列表，顺序与输入一致"),
      }),
      annotations: { ...writeAnnotations, idempotentHint: true },
    },
    async ({ updates }, ctx) =>
      toolResult(async () => service.updateTags(await userId(principal, store), updates), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "delete_tags",
    {
      description: "批量永久删除标签",
      inputSchema: z.strictObject({
        tagIds: z.array(opaqueIdText).min(1).max(100)
          .describe("要永久删除的标签 ID 列表"),
      }),
      outputSchema: z.object({
        deletedTagIds: z.array(opaqueIdText).describe("已删除的标签 ID 列表，顺序与输入一致"),
      }),
      annotations: destructiveAnnotations,
    },
    async ({ tagIds }, ctx) =>
      toolResult(async () => service.deleteTags(await userId(principal, store), tagIds), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "archive_tags",
    {
      description: "批量归档标签，归档后不再出现在正常标签列表中",
      inputSchema: z.strictObject({
        tagIds: z.array(opaqueIdText).min(1).max(100)
          .describe("要归档的标签 ID 列表"),
      }),
      outputSchema: z.object({
        archivedTagIds: z.array(opaqueIdText).describe("已归档的标签 ID 列表，顺序与输入一致"),
      }),
      annotations: { ...writeAnnotations, idempotentHint: true },
    },
    async ({ tagIds }, ctx) =>
      toolResult(async () => service.archiveTags(await userId(principal, store), tagIds), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "reorder_tags",
    {
      description: "按给定 ID 顺序重排标签的展示顺序",
      inputSchema: z.strictObject({
        orderedTagIds: z.array(opaqueIdText).min(1).max(100)
          .describe("按新顺序排列的标签 ID 列表"),
      }),
      outputSchema: z.object({
        orderedTagIds: z.array(opaqueIdText).describe("按新顺序保存的标签 ID 列表"),
      }),
      annotations: { ...writeAnnotations, idempotentHint: true },
    },
    async ({ orderedTagIds }, ctx) =>
      toolResult(async () => service.reorderTags(await userId(principal, store), orderedTagIds), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "reorder_tag_groups",
    {
      description: "按给定 ID 顺序重排标签组的展示顺序",
      inputSchema: z.strictObject({
        orderedGroupIds: z.array(opaqueIdText).min(1).max(100)
          .describe("按新顺序排列的标签组 ID 列表"),
      }),
      outputSchema: z.object({
        orderedGroupIds: z.array(opaqueIdText).describe("按新顺序保存的标签组 ID 列表"),
      }),
      annotations: { ...writeAnnotations, idempotentHint: true },
    },
    async ({ orderedGroupIds }, ctx) =>
      toolResult(async () => service.reorderTagGroups(await userId(principal, store), orderedGroupIds), ctx, principal, bindingTickets),
  );


  if (service.isRecoveryEnabled()) registerRecoveryTools(deps);
  if (principal.role === "admin") registerAdminTools(deps);
  return server;
}
