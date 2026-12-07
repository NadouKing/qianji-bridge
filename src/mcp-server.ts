import { randomUUID } from "node:crypto";

import {
  McpServer,
  UrlElicitationRequiredError,
  inputRequired,
  type CallToolResult,
  type InputRequiredResult,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import {
  BindingTicketManager,
  requireAccountPrincipal,
  requireAdmin,
  requirePatPrincipal,
  type AuthenticatedPat,
} from "./auth.ts";
import type { DataStore, PatRecord } from "./data-store.ts";
import { AppError, safeError } from "./errors.ts";
import {
  isCurrencySymbol,
  MAX_JAVA_LONG_ID_LENGTH,
  OPTIONAL_POSITIVE_ID_PATTERN,
  PARENT_ID_PATTERN,
  POSITIVE_ID_PATTERN,
} from "./ids.ts";
import {
  MAX_BILL_CURSOR_LENGTH,
  MAX_CATEGORY_NAME_LENGTH,
  MAX_MONEY,
  MAX_REFUNDS_PER_SOURCE_BILL,
  MAX_SEARCH_KEYWORD_LENGTH,
  MAX_TAG_NAME_LENGTH,
  TAG_COLOR_PATTERN,
} from "./bill-rules.ts";
import { MoneyTrackService } from "./qianji-service.ts";
import serverInstructions from "./server-instructions.md" with { type: "text" };
import { installOperationTools } from "./operation-tools.ts";
import { MAX_IMAGE_BYTES } from "./attachments.ts";

const bindingExpiryFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  dateStyle: "medium",
  timeStyle: "medium",
  hour12: false,
});
const positiveIdText = z.string().regex(POSITIVE_ID_PATTERN).max(MAX_JAVA_LONG_ID_LENGTH)
  .describe("ID");
const optionalAssetIdInputText = positiveIdText.nullable();
const parentIdText = z.string().regex(PARENT_ID_PATTERN).max(MAX_JAVA_LONG_ID_LENGTH)
  .describe("父分类 ID");
const bookIdText = z.string().regex(OPTIONAL_POSITIVE_ID_PATTERN).max(MAX_JAVA_LONG_ID_LENGTH)
  .describe("账本 ID，\"-1\" 表示默认账本");
const defaultBookIdText = bookIdText.optional().meta({
  description: "账本 ID，\"-1\" 表示默认账本",
  default: "-1",
});
const simpleBillTypeSchema = z.union([
  z.literal(0).describe("支出"),
  z.literal(1).describe("收入"),
]).describe("账单类型");
const knownBillTypeSchema = z.union([
  z.literal(0).describe("支出"),
  z.literal(1).describe("收入"),
  z.literal(2).describe("转账"),
  z.literal(3).describe("信用卡还款"),
  z.literal(4).describe("收回借出款"),
  z.literal(5).describe("待报销支出（报销源账单）"),
  z.literal(6).describe("新增借入"),
  z.literal(7).describe("新增借出"),
  z.literal(9).describe("偿还借入款"),
  z.literal(10).describe("借入利息支出"),
  z.literal(11).describe("借出利息收入"),
  z.literal(20).describe("退款子账单"),
  z.literal(21).describe("报销入账子账单"),
  z.literal(22).describe("报销批次汇总记录（由客户端构造用于合并展示，不是单笔报销入账）"),
]).describe("钱迹账单类型");
const billFlagOutputSchemas = {
  excludeFromIncomeExpense: z.boolean().describe("是否不计入收支统计，对应钱迹 APP 的“不计收支”选项"),
  excludeFromBudget: z.boolean().describe("是否不计入预算，对应钱迹 APP 的“不计预算”选项"),
};
const billFlagCreateSchemas = {
  excludeFromIncomeExpense: z.boolean().optional().default(false)
    .describe("是否不计入收支统计"),
  excludeFromBudget: z.boolean().optional().default(false)
    .describe("是否不计入预算"),
};
const billFlagPatchSchemas = {
  excludeFromIncomeExpense: z.boolean().optional()
    .describe("新的不计收支状态"),
  excludeFromBudget: z.boolean().optional()
    .describe("新的不计预算状态"),
};
const opaqueIdText = z.string().min(1);
const tagIdsSchema = z.array(opaqueIdText).max(100).describe("标签 ID 列表");
const writeTagIdsSchema = z.array(opaqueIdText).max(8)
  .refine((ids) => new Set(ids).size === ids.length, "标签 ID 不能重复")
  .meta({ uniqueItems: true });
// 部分 MCP 调用层会用 IEEE-754 直接判断 multipleOf: 0.01，导致 0.28 等合法金额被误拒
// 最多两位小数继续由 bill-rules.ts 的唯一金额校验入口保证
const positiveMoneySchema = z.number().finite().positive().max(MAX_MONEY);
const nonnegativeMoneySchema = z.number().finite().nonnegative().max(MAX_MONEY);
const expectedVersionSchema = z.string().regex(/^[a-f0-9]{64}$/).describe("最新对象查询返回的版本指纹，变化时拒绝写入");
const repeatScheduleSchema = z.strictObject({
  type: z.union([z.literal("day").describe("每天"), z.literal("week").describe("每周指定星期"), z.literal("month").describe("每月指定日期"), z.literal("year").describe("每年指定月日"), z.literal("workday").describe("钱迹法定工作日"), z.literal("bystep").describe("每隔指定天数")]).describe("周期类型"),
  values: z.array(z.union([z.number().int().describe("周、月或间隔天数"), z.string().describe("每年周期的 MM-DD")])).max(366).optional().describe("周为 1 至 7，月为 1 至 31，年为 MM-DD，间隔为单个 1 至 3650，day 和 workday 省略"),
}).describe("钱迹原生周期规则，不等同于基金交易日");
const catalogPatchIdentity = { id: z.string().min(1).max(100).describe("目录对象 ID，使用对应查询原值"), expectedVersion: expectedVersionSchema };
const catalogCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({action: z.literal("createBook").describe("创建账本"), name: z.string().trim().min(1).max(15).describe("新账本名称，最多 15 个字符")}),
  z.strictObject({action: z.literal("updateBook").describe("修改账本"), ...catalogPatchIdentity, name: z.string().trim().min(1).max(15).optional().describe("新账本名称"), visible: z.boolean().optional().describe("显示或隐藏，与名称分开修改")}),
  z.strictObject({action: z.literal("createAsset").describe("创建 CNY 现金或信用账户"),
    name: z.string().trim().min(1).max(40).describe("资产名称"), kind: z.union([z.literal("cash").describe("现金账户"), z.literal("credit").describe("信用账户")]).describe("资产类型"),
    balance: z.number().finite().min(-MAX_MONEY).max(MAX_MONEY).describe("明确的初始余额，CNY 元，信用负债使用负数"),
    includeInTotal: z.boolean().describe("是否计入总资产"),
    statementDay: z.number().int().min(1).max(31).optional().describe("信用账户必填的每月账单日，1 至 31 日"),
    paymentDay: z.number().int().min(1).max(31).optional().describe("信用账户必填的每月固定还款日，1 至 31 日"),
  }),
  z.strictObject({action: z.literal("updateAsset").describe("修改资产基础资料"), ...catalogPatchIdentity,
    name: z.string().trim().min(1).max(40).optional().describe("新资产名称"), remark: z.string().max(500).optional().describe("新备注"),
    includeInTotal: z.boolean().optional().describe("是否计入总资产"), visible: z.boolean().optional().describe("显示或隐藏，须与其他字段分开修改"),
  }),
  z.strictObject({action: z.literal("renameTagGroup").describe("标签组改名"), ...catalogPatchIdentity, name: z.string().trim().min(1).max(10).describe("新标签组名称，保留组内标签")}),
  z.strictObject({action: z.literal("deleteEmpty").describe("删除无账单、周期及分期引用的自有空对象"), ...catalogPatchIdentity, kind: z.union([z.literal("book").describe("自有空账本"), z.literal("asset").describe("零余额无引用资产")]).describe("删除对象类型")}),
]).describe("明确的目录管理操作，修改须提供最新版本指纹");
const currencySymbolSchema = z.string().min(1)
  .refine(isCurrencySymbol, "币种标识不能为空")
  .describe("币种标识");
const searchKeywordSchema = z.string().max(MAX_SEARCH_KEYWORD_LENGTH).trim().min(1);
const repaymentRuleTypeSchema = z.union([
  z.literal("dayOfMonth").describe("每月固定还款日"),
  z.literal("daysAfterStatement").describe("账单日后若干天"),
]).describe("还款规则类型");
const debtDirectionSchema = z.union([
  z.literal("borrowed").describe("借入"),
  z.literal("lent").describe("借出"),
]).describe("借贷方向");
const debtStatusSchema = z.union([
  z.literal("active").describe("进行中"),
  z.literal("ended").describe("已结束"),
]).describe("借贷状态");
const tagMatchSchema = z.union([
  z.literal("any").describe("匹配任一标签"),
  z.literal("all").describe("匹配全部标签"),
]).describe("标签匹配方式");
const billSortSchema = z.union([
  z.literal("timeDesc").describe("按账单时间倒序"),
  z.literal("timeAsc").describe("按账单时间正序"),
  z.literal("moneyDesc").describe("按账单金额倒序"),
  z.literal("moneyAsc").describe("按账单金额正序"),
]).describe("账单排序方式");
const statisticsUnitSchema = z.union([
  z.literal("day").describe("日"),
  z.literal("month").describe("月"),
  z.literal("year").describe("年"),
]).describe("统计期间单位");
const billSourceNameSchema = z.union([
  z.literal("manual").describe("手动记账"),
  z.literal("repeatTask").describe("周期任务"),
  z.literal("import").describe("导入记账"),
  z.literal("installment").describe("分期记账"),
  z.literal("automatic").describe("自动记账"),
  z.literal("unknown").describe("未知来源"),
]).describe("账单来源名称");
const patRoleSchema = z.union([
  z.literal("admin").describe("超级管理员"),
  z.literal("user").describe("普通用户"),
]).describe("PAT 角色");
const registrationMethodSchema = z.enum(["手机号", "微博", "QQ", "邮箱", "微信", "Apple ID", "华为账号"])
  .describe("注册方式");
const vipTypeSchema = z.union([
  z.literal("未开通").describe("没有会员权益"),
  z.literal("试用").describe("临时体验会员权益"),
  z.literal("单月VIP").describe("有效期为一个月的会员"),
  z.literal("6个月VIP").describe("有效期为六个月的会员"),
  z.literal("年VIP").describe("有效期为一年的会员"),
  z.literal("终身VIP").describe("永久有效的会员"),
  z.literal("VIP").describe("上游未细分的有效会员类型"),
]).describe("VIP 类型");
const bookVisibilitySchema = z.union([
  z.literal(1).describe("可见"),
  z.literal(0).describe("隐藏"),
]).describe("账本可见状态");
const bookExpiredSchema = z.union([
  z.literal(1).describe("成员账本已过期"),
  z.literal(0).describe("未标记过期"),
]).describe("账本过期状态");
const categoryTypeSchema = z.union([
  z.literal(0).describe("支出分类"),
  z.literal(1).describe("收入分类"),
]).describe("分类类型");
const categoryLevelSchema = z.union([
  z.literal(1).describe("一级分类"),
  z.literal(2).describe("二级分类"),
]).describe("分类层级");
const tagStatusSchema = z.union([
  z.literal(1).describe("正常"),
  z.literal(2).describe("归档"),
]).describe("标签状态");
const assetStatusSchema = z.union([
  z.literal(-1).describe("无状态"),
  z.literal(0).describe("正常"),
  z.literal(1).describe("债务或借贷已结束"),
  z.literal(2).describe("已隐藏"),
]).describe("资产状态");
const moneyUnitDescription = "使用币种主单位，不使用分、美分等最小货币单位，例如 CNY 8100 表示 8100 元，USD 63 表示 63 美元，JPY 500 表示 500 日元";
const billInputMoneyDescription = `默认使用所选资产币种，传 currencyConversion.sourceCurrency 时使用该来源币种，未选择资产且未指定来源币种时使用钱迹本位币，${moneyUnitDescription}`;
const adjustmentMoneyDescription = "对应钱迹 APP 主金额输入框：普通支出实际扣款为 money - discount，转账手续费场景转出 money、转入 money - fee，转账优惠场景转出 money - discount、转入 money";
const billAdjustmentMoneyDescription = `${adjustmentMoneyDescription}，${billInputMoneyDescription}`;
const sourceAssetMoneyDescription = `使用转出资产币种，${moneyUnitDescription}`;
const transferMoneyDescription = `${adjustmentMoneyDescription}，${sourceAssetMoneyDescription}`;
const transferEndpointDescription = "转出与转入资产必须不同，信用卡还款的转入资产必须是信用账户，债务或借贷资产不能作为转出或转入资产";
const sourceBillMoneyDescription = `使用源账单币种，${moneyUnitDescription}`;
const conversionTargetAmountDescription = "目标资产币种金额，目标币种等于本位币时与 baseAmount 同时传入则必须相等";
const conversionBaseAmountDescription = "本位币金额，目标币种等于本位币时与 targetAmount 同时传入则必须相等";
const patchConversionDescription = "新的跨币种换算信息，省略时资产不变则保持已保存换算并随金额按比例缩放，变更资产时按当前币种目录重算";
const billAssetIdDescription = "主关联资产 ID，用于收支、退款、报销入账和借贷资金账户，没有主关联资产时为 null";
const billFromIdDescription = "来源关联资产 ID，用于转账、信用卡还款和部分借贷流水，上游未返回时省略";
const billTargetIdDescription = "目标关联资产 ID，用于转账、信用卡还款和部分借贷流水，上游未返回时省略";

const bookSchema = z.object({
  bookId: bookIdText.describe("账本 ID"),
  name: z.string().describe("账本名称"),
  visible: bookVisibilitySchema,
  type: z.number().int().describe("钱迹动态下发的账本模板类型代码"),
  memberCount: z.number().int().describe("账本成员数量，单位为人"),
  expired: bookExpiredSchema,
});
const bookMemberSchema = z.object({
  userId: z.string().min(1).describe("账本成员用户 ID，可直接用于账单和统计的 memberIds 筛选"),
  name: z.string().describe("账本成员名称"),
});
const assetSchema = z.object({
  id: positiveIdText.describe("资产 ID"),
  name: z.string().describe("资产名称"),
  money: z.number().optional().describe(`资产当前余额，仅当 list_assets.includeBalances=true 时返回，${moneyUnitDescription}`),
  currency: currencySymbolSchema.describe("资产币种标识，钱迹原始值为空时按 APK 规则返回当前本位币"),
  type: z.number().int().describe("钱迹资产一级类型代码：1 资金，2 信用卡，3 充值，4 投资，5 债务记录，6 债务汇总，7 社会保障，其他值由钱迹动态目录定义"),
  subtype: z.number().int().describe("钱迹资产子类型代码：51 借入，52 借出，61 借入汇总，62 借出汇总，其他值由钱迹动态目录定义"),
  status: assetStatusSchema,
  inCount: z.number().int().describe("是否计入总资产：1 为计入，其他值为不计入"),
  credit: z.object({
    statementDay: z.number().int().positive().optional().describe("信用账户账单日，按每月自然日表示"),
    repaymentRule: z.object({
      type: repaymentRuleTypeSchema,
      value: z.number().int().positive().describe("固定还款日或账单日后的天数"),
    }).optional().describe("信用账户还款规则"),
    nextRepaymentDate: z.number().int().nonnegative().optional().describe("按钱迹规则计算的下一还款日，当前账号时区 当日零点 Unix 秒"),
    limit: z.number().nonnegative().optional().describe(`信用额度，仅当 list_assets.includeBalances=true 时返回，${moneyUnitDescription}`),
  }).optional().describe("仅信用账户返回的账单日、还款规则和下一还款日，额度仅在 includeBalances=true 时返回"),
});
const assetGroupSchema = z.object({
  name: z.string().describe("资产分组名称，分组标题不可用于账单资产 ID"),
  children: z.array(assetSchema).describe("组内资产列表"),
});
const categoryFields = {
  id: positiveIdText.describe("分类 ID"),
  name: z.string().describe("分类名称"),
  type: categoryTypeSchema,
  level: categoryLevelSchema,
  parentId: parentIdText.describe("父分类 ID，-1 或 0 表示无父分类"),
};
const categoryChildSchema = z.object(categoryFields);
const categorySchema = z.object({
  ...categoryFields,
  children: z.array(categoryChildSchema).describe("直属二级分类，没有二级分类时为空数组"),
});
const categoryNameText = z.string().trim().min(1).max(MAX_CATEGORY_NAME_LENGTH)
  .describe("分类名称");
const tagNameText = z.string().trim().min(1).max(MAX_TAG_NAME_LENGTH)
  .describe("标签名称");
const tagColorText = z.string().trim().regex(TAG_COLOR_PATTERN)
  .describe("标签颜色，六位十六进制色值，如 \"ff0000\"");
const createdTagGroupSchema = z.object({
  groupId: opaqueIdText.describe("标签组 ID，不透明非空字符串"),
  name: z.string().describe("标签组名称"),
});
const categoryIconSchema = z.object({
  group: z.string().describe("图标分组标识"),
  groupName: z.string().describe("图标分组名称"),
}).passthrough();
const tagSchema = z.object({
  id: z.string().min(1).describe("标签 ID，不透明非空字符串"),
  name: z.string().describe("标签名称"),
  status: tagStatusSchema,
});
const tagGroupSchema = z.object({
  groupId: z.string().describe("标签组 ID，不透明字符串，空字符串表示默认组，不可作为账单标签 ID"),
  name: z.string().describe("标签组名称，默认组名称可能为空，分组标题不可选择"),
  children: z.array(tagSchema).describe("组内标签列表"),
});
const billRelationshipSchemas = {
  refundSourceBillId: positiveIdText.optional().describe("退款来源账单 ID，仅退款子账单返回"),
  refundBillIds: z.array(positiveIdText).optional().describe("源账单关联的退款账单 ID 列表"),
  refundProgress: z.object({
    totalAmount: z.number().nonnegative().describe("累计退款金额，使用源账单币种且保留超额退款事实"),
    remainingAmount: z.number().nonnegative().describe("按 APK 口径计算的剩余可退款金额，使用源账单币种且超额退款后为 0"),
  }).optional().describe("源账单存在退款关系时返回的退款进度"),
  reimbursementSourceBillId: positiveIdText.optional().describe("报销来源账单 ID，仅报销子账单返回"),
  reimbursementBillIds: z.array(positiveIdText).optional().describe("源账单关联的报销账单 ID 列表"),
  reimbursementProgress: z.object({
    totalAmount: z.number().nonnegative().describe("累计报销金额，使用源账单币种且保留超额报销事实"),
    remainingAmount: z.number().nonnegative().describe("按 APK 口径扣除退款和报销后的剩余可报销金额，使用源账单币种且超额报销后为 0"),
  }).optional().describe("源账单存在报销关系时返回的报销进度"),
};
const currencyConversionSchema = z.object({
  sourceCurrency: currencySymbolSchema.describe("用户原始记账或转出金额使用的币种标识"),
  sourceAmount: z.number().describe("用户输入的来源币种主金额，手续费或优惠由账单自身字段解释"),
  targetCurrency: currencySymbolSchema.optional().describe("入账资产或转入资产使用的目标币种标识，没有目标资产时省略"),
  targetAmount: z.number().optional().describe("写入目标资产的换算金额，仅在 targetCurrency 存在时返回"),
  baseCurrency: currencySymbolSchema.optional().describe("该账单写入时的钱迹账户本位币标识，APK 省略与来源币种重复的本位信息时省略"),
  baseAmount: z.number().optional().describe("该账单写入时保存的本位币金额，与 baseCurrency 同时出现，历史统计不按最新价格重算"),
}).describe("账单写入时保存的完整跨币种结果，同币种且钱迹未生成 extra.curr 时整体省略");
const billAttributionSchemas = {
  createdBy: z.object({
    userId: z.string().describe("记账人的钱迹用户 ID，上游缺失时为空字符串"),
    name: z.string().describe("记账人显示名，上游缺失时为空字符串"),
  }).describe("账单记账人"),
  source: z.object({
    code: z.number().int().describe("钱迹账单来源原始代码"),
    name: billSourceNameSchema,
  }).describe("账单创建来源"),
  currencyConversion: currencyConversionSchema.optional(),
};
const billFields = {
  id: positiveIdText.describe("账单 ID 的十进制字符串"),
  bookId: bookIdText.describe("账本 ID"),
  time: z.number().int().describe("账单发生时间，Unix 秒"),
  type: knownBillTypeSchema,
  money: z.number().describe(`普通支出、转账或信用卡还款对应 APP 主金额输入框，其他类型为钱迹业务金额，${moneyUnitDescription}`),
  fee: z.number().nonnegative().optional().describe(`转账或信用卡还款手续费，包含在 money 中，转入金额为 money - fee，其他类型省略，${moneyUnitDescription}`),
  discount: z.number().nonnegative().optional().describe(`普通支出、转账或信用卡还款优惠，实际支出或转出金额为 money - discount，其他类型省略，${moneyUnitDescription}`),
  categoryId: positiveIdText.nullable().describe("分类 ID，不需要分类的账单为 null"),
  assetId: positiveIdText.nullable().describe(billAssetIdDescription),
  fromId: positiveIdText.optional().describe(billFromIdDescription),
  targetId: positiveIdText.optional().describe(billTargetIdDescription),
  remark: z.string().describe("账单备注"),
  ...billAttributionSchemas,
  ...billFlagOutputSchemas,
  ...billRelationshipSchemas,
};
const billSummarySchema = z.object({
  ...billFields,
  tagIds: z.array(z.string()).describe("标签 ID 列表"),
});
const billSchema = z.object({
  ...billFields,
  createTime: z.number().int().describe("账单创建时间，Unix 秒"),
  imageUrls: z.array(z.url()).describe("账单附件图片的 HTTPS 原图地址，按原顺序返回，无图片时为空数组，读取图片时不要发送 MCP PAT 或钱迹登录凭据"),
  updateTime: z.number().int().optional().describe("账单更新时间，Unix 秒"),
  tagIds: z.array(z.string()).optional().describe("标签 ID 列表"),
});
const patMetadataSchema = z.object({
  id: z.number().int().positive().describe("PAT 内部标识"),
  accountId: z.number().int().positive().nullable().describe("关联钱迹账号的内部标识，null 表示未绑定"),
  uid: z.string().nullable().describe("关联的钱迹用户 ID，null 表示未绑定"),
  role: patRoleSchema,
  remark: z.string().describe("用于识别 PAT 的备注"),
  expiresAt: z.number().int().positive().nullable().describe("PAT 过期时间，Unix 秒，null 表示永不过期"),
  createdAt: z.number().int().positive().describe("PAT 创建时间，Unix 秒"),
});
const createdPatSchema = patMetadataSchema.extend({
  token: z.string().describe("新创建且仅本次返回的完整明文 PAT"),
});
const userInfoFields = {
  id: z.string().min(1).describe("钱迹用户 ID，不透明非空字符串"),
  name: z.string().describe("钱迹用户名称"),
  avatar: z.string().describe("头像 URL，未设置时为空字符串"),
  registrationMethod: registrationMethodSchema.optional().describe("钱迹账号注册方式，上游代码无法识别时不返回"),
  registeredAt: z.number().int().nonnegative().describe("注册时间，Unix 秒"),
  vipType: vipTypeSchema.describe("钱迹会员类型名称，未知的有效会员类型统一显示为 VIP，不暴露上游代码"),
  vipStart: z.number().int().nonnegative().nullable().describe("VIP 生效时间，Unix 秒，未开通时为 null"),
  vipEnd: z.number().int().nonnegative().nullable().describe("VIP 失效时间，Unix 秒，该秒起视为过期，未开通时为 null"),
  baseCurrency: currencySymbolSchema.describe("当前钱迹账户本位币标识，跨币种记账和默认统计口径均以此为准"),
};

const billCurrencyInputSchema = z.strictObject({
  sourceCurrency: currencySymbolSchema.describe("普通账单的来源币种标识"),
  targetAmount: nonnegativeMoneySchema.optional().describe(conversionTargetAmountDescription),
  baseAmount: nonnegativeMoneySchema.optional().describe(conversionBaseAmountDescription),
});
const derivedCurrencyInputSchema = z.strictObject({
  targetAmount: nonnegativeMoneySchema.optional().describe(conversionTargetAmountDescription),
  baseAmount: nonnegativeMoneySchema.optional().describe(conversionBaseAmountDescription),
}).refine((value) => value.targetAmount !== undefined || value.baseAmount !== undefined, "currencyConversion 至少包含 targetAmount 或 baseAmount")
  .meta({ required: [] });
const userInfoSchema = z.discriminatedUnion("isVip", [
  z.strictObject({
    ...userInfoFields,
    isVip: z.literal(true).describe("有效 VIP"),
  }),
  z.strictObject({
    ...userInfoFields,
    isVip: z.literal(false).describe("非有效 VIP"),
  }),
]);

const createInput = z.strictObject({
  bookId: defaultBookIdText,
  time: z.number().int().nonnegative().optional().describe("账单发生时间，Unix 秒，省略时使用服务器当前时间"),
  type: simpleBillTypeSchema,
  money: positiveMoneySchema.describe(billAdjustmentMoneyDescription),
  discount: nonnegativeMoneySchema.optional()
    .describe(`支出优惠金额，实际扣款为 money - discount，${billInputMoneyDescription}`),
  categoryId: positiveIdText.describe("账单分类 ID"),
  assetId: optionalAssetIdInputText.optional()
    .describe("账单资产 ID，null 表示不选择资产"),
  remark: z.string().max(500).optional().describe("账单备注"),
  tagIds: writeTagIdsSchema.optional().describe("账单标签 ID 列表"),
  ...billFlagCreateSchemas,
  reimbursable: z.boolean().optional().default(false)
    .describe("是否将支出标记为待报销"),
  currencyConversion: billCurrencyInputSchema.optional()
    .describe("跨币种普通账单的换算信息"),
}).refine(({ money, discount = 0 }) => discount <= money, {
  message: "discount 不能大于 money",
});
const patchSchema = z
  .strictObject({
    bookId: bookIdText.optional()
      .describe("新的账本 ID"),
    time: z.number().int().nonnegative().optional().describe("新的账单发生时间，Unix 秒"),
    money: positiveMoneySchema.optional().describe(`新的${billAdjustmentMoneyDescription}`),
    discount: nonnegativeMoneySchema.optional()
      .describe(`新的支出优惠金额，传 0 表示清除优惠，${billInputMoneyDescription}`),
    categoryId: positiveIdText.optional().describe("新的账单分类 ID"),
    assetId: optionalAssetIdInputText.optional().describe("新的账单资产 ID，null 表示清除资产"),
    remark: z.string().max(500).optional().describe("新的账单备注"),
    tagIds: writeTagIdsSchema.optional().describe("完整替换后的标签 ID 列表，空数组表示清除全部标签"),
    ...billFlagPatchSchemas,
    reimbursable: z.boolean().optional()
      .describe("新的待报销状态"),
    currencyConversion: billCurrencyInputSchema.optional()
      .describe(patchConversionDescription),
  })
  .refine((patch) => Object.keys(patch).length > 0, "patch 不能为空")
  .refine(({ money, discount }) => money === undefined || discount === undefined || discount <= money, "discount 不能大于 money")
  .meta({ required: [] });

const createTransferInput = z.strictObject({
  bookId: defaultBookIdText,
  time: z.number().int().nonnegative().optional().describe("转账或还款发生时间，Unix 秒，省略时使用服务器当前时间"),
  money: positiveMoneySchema.describe(transferMoneyDescription),
  fromAssetId: positiveIdText.describe("转出资产 ID"),
  targetAssetId: positiveIdText.describe("转入资产 ID"),
  creditRepayment: z.boolean().optional().default(false)
    .describe("是否将本次操作记为信用卡还款"),
  fee: nonnegativeMoneySchema.optional().default(0)
    .describe(`手续费金额，包含在 money 中，转入金额为 money - fee，${sourceAssetMoneyDescription}`),
  discount: nonnegativeMoneySchema.optional().default(0)
    .describe(`优惠金额，实际转出为 money - discount，转入为 money，${sourceAssetMoneyDescription}`),
  remark: z.string().max(500).optional().describe("转账或还款备注"),
  tagIds: writeTagIdsSchema.optional().describe("转账或还款标签 ID 列表"),
  ...billFlagCreateSchemas,
  currencyConversion: derivedCurrencyInputSchema.optional()
    .describe("跨币种转账的换算信息"),
}).refine(({ fee = 0, discount = 0 }) => fee === 0 || discount === 0, {
  message: "fee 与 discount 不能同时大于 0",
}).refine(({ money, fee = 0, discount = 0 }) => fee <= money && discount <= money, {
  message: "fee 和 discount 不能大于 money",
});
const transferPatchSchema = z.strictObject({
  bookId: bookIdText.optional().describe("新的账本 ID"),
  time: z.number().int().nonnegative().optional().describe("新的转账或还款时间，Unix 秒"),
  money: positiveMoneySchema.optional().describe(`新的${transferMoneyDescription}`),
  fromAssetId: positiveIdText.optional().describe("新的转出资产 ID"),
  targetAssetId: positiveIdText.optional().describe("新的转入资产 ID"),
  creditRepayment: z.boolean().optional()
    .describe("新的信用卡还款标记"),
  fee: nonnegativeMoneySchema.optional()
    .describe(`新的手续费金额，包含在调整后的 money 中，传 0 会清除手续费和优惠，传正值会清除原优惠，${sourceAssetMoneyDescription}`),
  discount: nonnegativeMoneySchema.optional()
    .describe(`新的优惠金额，实际转出为调整后的 money - discount，转入为调整后的 money，传 0 会清除手续费和优惠，传正值会清除原手续费，${sourceAssetMoneyDescription}`),
  remark: z.string().max(500).optional().describe("新的转账或还款备注"),
  tagIds: writeTagIdsSchema.optional().describe("完整替换后的转账或还款标签 ID 字符串列表，空数组表示清除"),
  ...billFlagPatchSchemas,
  currencyConversion: derivedCurrencyInputSchema.optional()
    .describe(patchConversionDescription),
})
  .refine((patch) => Object.keys(patch).length > 0, "patch 不能为空")
  .refine(({ fee = 0, discount = 0 }) => fee === 0 || discount === 0, "fee 与 discount 不能同时大于 0")
  .refine(({ money, fee, discount }) => money === undefined || ((fee === undefined || fee <= money) && (discount === undefined || discount <= money)), "fee 和 discount 不能大于 money")
  .meta({ required: [] });
const refundFields = {
  money: positiveMoneySchema.describe(`退款金额，${sourceBillMoneyDescription}`),
  time: z.number().int().nonnegative().optional().describe("退款发生时间，Unix 秒，创建时省略则使用服务器当前时间与源账单时间加 1 秒的较大值"),
  assetId: optionalAssetIdInputText.optional().describe("退款入账资产 ID，省略时使用源账单资产，null 表示不指定资产"),
  remark: z.string().max(500).optional().describe("退款备注"),
  tagIds: writeTagIdsSchema.optional().describe("退款标签 ID 列表"),
  currencyConversion: derivedCurrencyInputSchema.optional()
    .describe("退款的跨币种换算信息"),
};
const refundPatchSchema = z.strictObject({
  money: refundFields.money.optional().describe(`新的退款金额，${sourceBillMoneyDescription}`),
  time: refundFields.time.describe("新的退款发生时间，Unix 秒"),
  assetId: refundFields.assetId.describe("新的退款入账资产 ID，null 表示清除资产"),
  remark: refundFields.remark.describe("新的退款备注"),
  tagIds: refundFields.tagIds.describe("完整替换后的退款标签 ID 列表，空数组表示清除"),
  currencyConversion: refundFields.currencyConversion
    .describe("新的退款跨币种换算信息"),
}).refine((patch) => Object.keys(patch).length > 0, "patch 不能为空").meta({ required: [] });
const debtAccountSchema = z.object({
  id: positiveIdText.describe("借入或借出记录对应的钱迹资产 ID"),
  name: z.string().describe("借入或借出记录名称"),
  direction: debtDirectionSchema,
  status: debtStatusSchema,
  currency: currencySymbolSchema.describe("本金、余额和已还或已收金额使用的币种标识"),
  principal: z.number().nonnegative().describe("原始本金的非负展示值，使用 currency 指定的币种主单位"),
  balance: z.number().nonnegative().describe("当前剩余余额的非负展示值，使用 currency 指定的币种主单位"),
  startDate: z.string().describe("开始日期，上游未设置时为空字符串"),
  endDate: z.string().describe("计划还款或收款日期，与 status 是否 ended 无直接关系，上游未设置时为空字符串"),
  finishedAt: z.number().int().positive().optional().describe("实际结束时间，Unix 秒，仅 status=ended 且钱迹记录了结束时间时返回"),
  totalPaid: z.number().nonnegative().describe("借入已还金额或借出已收金额的非负展示值，使用 currency 指定的币种主单位"),
});

const statisticsRangeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("month").describe("按自然月统计"),
    year: z.number().int().min(1970).max(9999).describe("统计年份"),
    month: z.number().int().min(1).max(12).describe("统计月份"),
  }),
  z.strictObject({ kind: z.literal("year").describe("按自然年统计"), year: z.number().int().min(1970).max(9999).describe("统计年份") }),
  z.strictObject({
    kind: z.literal("custom").describe("按自定义 Unix 秒区间统计"),
    startTime: z.number().int().nonnegative().describe("自定义统计起点，Unix 秒，包含边界"),
    endTime: z.number().int().nonnegative().describe("自定义统计终点，Unix 秒，包含边界"),
  }).refine(({ startTime, endTime }) => startTime <= endTime, "startTime 不能晚于 endTime"),
  z.strictObject({ kind: z.literal("all").describe("统计所选账本的全部账单时间范围") }),
]);
const statisticsSummarySchema = z.object({
  totalIncome: z.number().describe("总收入：纯收入、报销收入和退款收入之和，债务利息收入已包含在纯收入内"),
  totalSpend: z.number().describe("总支出：纯支出、报销支出、手续费和退款支出之和，债务利息支出已包含在纯支出内"),
  balance: z.number().describe("结余，固定为 totalIncome - totalSpend"),
  pureIncome: z.number().describe("收入和借出利息收入扣除关联退款后的正数部分，不含报销收入和退款收入"),
  pureSpend: z.number().describe("支出和借入利息支出扣除关联退款后的正数部分，不含报销支出、退款支出和手续费"),
  transferAmount: z.number().describe("转账的 APK 统计金额总额：同币种使用扣除手续费或优惠后的保存金额，跨币种使用所选统计币种的历史换算金额，仅展示资金流转，不计入总收支"),
  creditRepaymentAmount: z.number().describe("信用卡还款的 APK 统计金额总额：同币种使用扣除手续费或优惠后的保存金额，跨币种使用所选统计币种的历史换算金额，仅展示还款，不重复计入总收支"),
  reimbursementAmount: z.number().describe("待报销源账单扣除关联退款后不低于 0 的报销基数，本身不直接计入总收支"),
  reimbursementIncome: z.number().describe("已报销金额超过报销基数的正差额，计入总收入"),
  reimbursementSpend: z.number().describe("已有报销关系的待报销源账单中，报销基数超过已报销金额的正差额，计入总支出"),
  refundAmount: z.number().describe("退款子账单金额总额，退款对收支的影响已作用于源账单"),
  refundIncome: z.number().describe("支出、待报销支出或借入利息支出的关联退款超过源金额形成的正差额，计入总收入"),
  refundSpend: z.number().describe("收入或借出利息收入的关联退款超过源金额形成的正差额，计入总支出"),
  feeAmount: z.number().describe("未标记不计收支账单的正 transfee 合计，计入总支出"),
  discountAmount: z.number().describe("未标记不计收支账单的负 transfee 绝对值合计，仅展示优惠规模，不再从总支出重复扣减"),
  excludedFromIncomeExpenseAmount: z.number().describe("标记为不计收支的主金额合计，其中普通收支和债务利息使用扣除关联退款后的正数部分，待报销支出使用报销差额或未报销主金额，不进入总收支，转账、还款和退款子账单不计入此字段"),
  excludedFromBudgetAmount: z.number().describe("标记为不计预算的主金额合计，其中普通收支和债务利息使用扣除关联退款后的正数部分，待报销支出使用报销差额或未报销主金额，这些金额仍可能计入收支，转账、还款和退款子账单不计入此字段"),
});
const categoryStatSchema: z.ZodType = z.lazy(() => z.object({
  categoryId: positiveIdText.optional().describe("真实分类 ID，特殊债务利息行省略"),
  billType: z.number().int().optional().describe("特殊类型行的钱迹账单类型，普通分类省略"),
  name: z.string().describe("分类名称或特殊账单类型名称"),
  amount: z.number().describe("分类总金额，一级分类包含 children"),
  directAmount: z.number().describe("直接记在该分类上的金额，一级分类不含子分类金额"),
  percentage: z.number().min(0).describe("占对应总收入或总支出的比例，分母为 0 时为 0"),
  children: z.array(categoryStatSchema).describe("直属二级分类，按金额降序，没有时为空数组"),
}));
const statisticsOutputSchema = z.object({
  range: z.object({
    startTime: z.number().int().describe("实际统计起点，Unix 秒，包含边界"),
    endTime: z.number().int().describe("实际统计终点，Unix 秒，包含边界"),
    timezoneOffsetSeconds: z.number().describe("期间起点的 UTC 偏移秒数，期间内夏令时可能变化"),
    timeZone: z.string().describe("日期分桶的 IANA 时区"),
  }).describe("实际使用的统计时间范围"),
  currency: currencySymbolSchema.describe("响应中全部金额使用的币种标识，未指定时为当前本位币"),
  availableCurrencies: z.array(currencySymbolSchema).describe("应用其他筛选后可选的来源币种标识集合，并包含当前本位币"),
  summary: statisticsSummarySchema.describe("按 APK 口径计算的总额明细"),
  counts: z.object({
    matchedBillCount: z.number().int().nonnegative().describe("应用全部筛选后的原始账单条数，包括不贡献总收支的转账、还款和不计收支账单"),
    incomeItemCount: z.number().int().nonnegative().describe("实际产生正收入分量的条目数，不等同于账单总数"),
    spendItemCount: z.number().int().nonnegative().describe("实际产生正支出分量的条目数，不等同于账单总数"),
    reimbursementBillCount: z.number().int().nonnegative().describe("参与报销金额统计的待报销源账单条数"),
  }).describe("匹配账单及实际收入、支出、报销条目计数"),
  average: z.object({
    unit: statisticsUnitSchema.describe("APK 按范围选择的平均和时间序列期间单位"),
    periodCount: z.number().int().nonnegative().describe("平均值分母，其中 unit=day 时，自然月只计已经完整结束的日历日，跨度不超过 365 天的自定义范围以 startTime 为起点，以 endTime 后一秒与当前 当前账号时区 自然日零点中的较早者为终点，按自然日差计数，夏令时不按固定 86400 秒折算，范围内无账单的期间也计入，因此进行中的当天不计入，仅查询当天时即使有账单也可能为 0，而 unit=month/year 时只计有账单期间，跨度超过 365 天的自定义范围使用 year"),
    income: z.number().describe("totalIncome / periodCount，分母为 0 时为 0"),
    spend: z.number().describe("totalSpend / periodCount，分母为 0 时为 0"),
    balance: z.number().describe("平均收入减平均支出"),
  }).describe("APK 按范围选择的期间平均值"),
  categoryBreakdown: z.object({
    spend: z.array(categoryStatSchema).describe("支出分类构成，仅含支出、借入利息支出和待报销支出的报销差额，不含手续费和退款支出，按金额降序"),
    income: z.array(categoryStatSchema).describe("收入分类构成，仅含收入和借出利息收入，不含报销收入和退款收入，按金额降序"),
  }).describe("按支出和收入分开的分类构成，百分比分母分别为 totalSpend 和 totalIncome，未纳入分类的金额会使比例合计小于 100%"),
  memberBreakdown: z.array(z.object({
    userId: z.string().describe("记账人的钱迹用户 ID"),
    name: z.string().describe("记账人显示名，上游缺失时为空字符串"),
    income: z.number().describe("该成员账单按同一口径计算的总收入"),
    spend: z.number().describe("该成员账单按同一口径计算的总支出"),
    balance: z.number().describe("该成员收入减支出"),
  })).describe("按记账人汇总的收入、支出和结余"),
  timeSeries: z.object({
    unit: statisticsUnitSchema.describe("与 average.unit 相同的期间粒度"),
    items: z.array(z.object({
      period: z.string().describe("有匹配账单的期间键：YYYY-MM-DD、YYYY-MM 或 YYYY"),
      income: z.number().describe("该期间总收入"),
      spend: z.number().describe("该期间总支出"),
      balance: z.number().describe("该期间收入减支出"),
    })).describe("按 当前账号时区 分桶且不补空期间的时间序列"),
  }).describe("按 APK 选择的日期粒度汇总趋势"),
});

const budgetPeriodInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("month").describe("月度预算"),
    year: z.number().int().min(1970).max(9999).describe("预算年份"),
    month: z.number().int().min(1).max(12).describe("预算月份"),
  }),
  z.strictObject({
    kind: z.literal("year").describe("年度预算"),
    year: z.number().int().min(1970).max(9999).describe("预算年份"),
  }),
]);
const budgetRangeFields = {
  startTime: z.number().int().describe("实际预算期间起点，Unix 秒，包含边界"),
  endTime: z.number().int().describe("实际预算期间终点，Unix 秒，包含边界"),
  timezoneOffsetSeconds: z.number().describe("期间起点的 UTC 偏移秒数"),
  timeZone: z.string().describe("预算自然日的 IANA 时区"),
};
const budgetTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("total").describe("总预算") }),
  z.strictObject({ kind: z.literal("category").describe("分类预算"), categoryId: positiveIdText.describe("本账本的支出分类 ID") }),
]).describe("预算设置目标");
const budgetPeriodOutputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("month").describe("月度预算"),
    year: z.number().int().min(1970).max(9999).describe("预算标签年份"),
    month: z.number().int().min(1).max(12).describe("预算标签月份"),
    ...budgetRangeFields,
  }),
  z.object({
    kind: z.literal("year").describe("年度预算"),
    year: z.number().int().min(1970).max(9999).describe("预算年份"),
    ...budgetRangeFields,
  }),
]);
const budgetSpendingScopeSchema = z.union([
  z.literal("allExpenses").describe("总预算严格高于分类预算总额时统计全部支出及转账或还款手续费"),
  z.literal("budgetedCategories").describe("未单独设置更高总预算时只统计已有预算分类下的支出"),
]).describe("预算消耗范围");
const budgetCategoryFields = {
  categoryId: positiveIdText.describe("预算分类 ID"),
  name: z.string().describe("预算分类名称"),
  limit: z.number().nonnegative().describe("分类有效限额，一级分类取自身限额与直属预算子分类限额之和的较大值，二级分类使用自身限额"),
  used: z.number().nonnegative().describe("该分类已消耗金额，一级分类包含直属子分类，普通支出和借入利息支出扣除退款，待报销源账单扣除退款与报销入账，同时排除不计预算金额"),
  remaining: z.number().describe("分类剩余额度，固定为 limit - used，负数表示超支"),
  billCount: z.number().int().nonnegative().describe("该分类范围内的支出、借入利息支出和待报销源账单笔数，单位为条，零消耗及不计预算账单仍计入"),
};
const budgetCategoryChildSchema = z.object({
  ...budgetCategoryFields,
  children: z.array(z.never()).max(0).describe("二级分类没有下级分类，固定为空数组"),
});
const budgetCategorySchema = z.object({
  ...budgetCategoryFields,
  children: z.array(budgetCategoryChildSchema).describe("已设置预算的直属二级分类，没有时为空数组"),
});
const budgetSummarySchema = z.object({
  spendingScope: budgetSpendingScopeSchema,
  limit: z.number().nonnegative().describe("有效预算总额，取总预算与按父子分类去重后的分类预算总额较大值"),
  used: z.number().nonnegative().describe("预算已消耗金额，按 spendingScope 使用全部预算支出及转账或还款手续费，或只使用已有预算分类支出"),
  remaining: z.number().describe("预算剩余额度，固定为 limit - used，负数表示超支"),
  excludedFromBudgetAmount: z.number().nonnegative().describe("标记为不计预算的普通支出、借入利息支出和待报销源账单金额，已扣除退款和报销入账且不计入 used，转账、还款及其手续费不计入此字段"),
  dailyAverageBudget: z.number().nonnegative().describe("期间日均预算，固定为 limit 除以实际预算期间包含未来日期在内的全部日历日数"),
  remainingDailyAverage: z.number().nonnegative().optional().describe("当前月尚未超支时的剩余日均预算，固定为 remaining 除以包含当天在内的剩余日历日数，其他期间省略"),
});
const budgetOutputSchema = z.object({
  period: budgetPeriodOutputSchema.describe("预算标签及按账本月份起始日换算后的实际时间范围"),
  currency: currencySymbolSchema.describe("响应中全部金额使用的当前钱迹账户本位币标识"),
  configured: z.boolean().describe("该期间是否存在正数总预算或分类预算，false 时 summary 为 null 且 categories 为空数组"),
  summary: budgetSummarySchema.nullable().describe("预算总览，没有配置预算时为 null"),
  categories: z.array(budgetCategorySchema).describe("按一级分类与直属二级分类组织的预算明细，未设置预算的分类不返回"),
  dailyStatistics: z.array(z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("当前账号时区 日历日期，格式为 YYYY-MM-DD"),
    spend: z.number().nonnegative().describe("当日预算支出，按 spendingScope 统计并排除不计预算金额"),
    cumulativeSpend: z.number().nonnegative().describe("从预算期间起点到当日的累计预算支出"),
    remaining: z.number().describe("当日结束后的预算剩余额度，固定为 summary.limit - cumulativeSpend，负数表示超支"),
  })).optional().describe("逐日预算统计，仅 includeDailyStatistics=true 时返回并补齐期间内每个日历日"),
});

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
  installOperationTools(server, service, () => userId(principal, store));

  const financeName = z.string().min(1).max(40).describe("自定义名称");
  const financeRemark = z.string().max(500).describe("用途备注");
  const financeDate = z.iso.date().describe("自然日 YYYY-MM-DD");
  const financeTime = z.number().int().nonnegative().describe("Unix 秒");
  const debtPrincipalSchema = nonnegativeMoneySchema.describe(`本金，纯利息还款可为零，${moneyUnitDescription}`);
  const debtCommand = z.discriminatedUnion("action", [
    z.strictObject({action:z.literal("create").describe("新建借贷及原生本金账单"), name:financeName,
      direction:z.union([z.literal("borrowed").describe("借入"),z.literal("lent").describe("借出")]).describe("借贷方向"),money:positiveMoneySchema.describe(`本金，${moneyUnitDescription}`),bookId:bookIdText,cashAssetId:positiveIdText.describe("CNY 资金账户 ID"),startDate:financeDate,endDate:financeDate.optional(),remark:financeRemark}),
    z.strictObject({action:z.literal("addPrincipal").describe("追加本金"),debtId:positiveIdText.describe("借贷 ID"),expectedVersion:expectedVersionSchema,cashAssetId:positiveIdText.describe("CNY 资金账户 ID"),bookId:bookIdText,money:positiveMoneySchema.describe(`本金，${moneyUnitDescription}`),time:financeTime,remark:financeRemark}),
    z.strictObject({action:z.literal("repay").describe("归还或收回本金并单独记录利息"),debtId:positiveIdText.describe("借贷 ID"),expectedVersion:expectedVersionSchema,cashAssetId:positiveIdText.describe("CNY 资金账户 ID"),bookId:bookIdText,money:debtPrincipalSchema,interest:nonnegativeMoneySchema.describe("独立利息主单位"),time:financeTime,remark:financeRemark}),
    z.strictObject({action:z.literal("finish").describe("结清零本金借贷"),debtId:positiveIdText.describe("借贷 ID"),expectedVersion:expectedVersionSchema,endDate:financeDate}),
    z.strictObject({action:z.literal("deleteSettled").describe("永久删除已结清本金循环及全部本金账单，服务端退回还款金额并返回资金余额影响，仅支持无利息、无附件、每个资金账户净流动为零的记录"),debtId:positiveIdText.describe("借贷 ID"),expectedVersion:expectedVersionSchema,billIds:z.array(positiveIdText).min(1).max(100).describe("全部关联本金账单 ID，必须同时提供对应 expectedBills 指纹")}),
  ]).describe("原生借贷操作，需持久回执，暂限明确 CNY 资金账户");
  server.registerTool("get_debt_details", {
    description:"读取借贷详情及版本指纹", inputSchema:z.strictObject({debtId:positiveIdText.describe("借贷 ID")}),
    outputSchema:z.record(z.string(),z.unknown()).describe("借贷公开字段及版本"),annotations:readAnnotations,
  },async ({debtId},ctx)=>toolResult(async()=>service.getDebtDetails(await userId(principal,store),debtId),ctx,principal,bindingTickets));
  server.registerTool("manage_debt", {
    description:"创建借贷、追加本金、归还本金与利息、结清或按明确账单清单删除已结清本金循环，核验原生关系、历史账单和余额",
    inputSchema:z.strictObject({command:debtCommand}),outputSchema:z.record(z.string(),z.unknown()).describe("已核验借贷详情、版本和账单编号或删除结果"),annotations:{...writeAnnotations,destructiveHint:true},
  },async ({command},ctx)=>toolResult(async()=>service.manageDebt(await userId(principal,store),command),ctx,principal,bindingTickets));
  server.registerTool("list_installments", {
    description:"直接读取分期目录和版本，不从历史账单猜测当前设置",inputSchema:z.strictObject({}).meta({required:[]}),
    outputSchema:z.object({results:z.array(z.record(z.string(),z.unknown())).describe("分期设置、剩余本金费用及版本")}),annotations:readAnnotations,
  },async (_,ctx)=>toolResult(async()=>({results:await service.listInstallments(await userId(principal,store))}),ctx,principal,bindingTickets));
  const feeMethod = z.union([z.literal("average").describe("平均分配"),z.literal("first").describe("首期收取"),z.literal("last").describe("末期收取")]).describe("手续费分配方式");
  const remainder = z.union([z.literal("first").describe("首期补余数"),z.literal("last").describe("末期补余数")]).describe("本金和平均手续费的分币余数位置");
  const installmentCommand=z.discriminatedUnion("action",[
    z.strictObject({action:z.literal("create").describe("从未来自然日创建原生分期"),name:financeName,assetId:positiveIdText.describe("独立 CNY 信用账户 ID"),bookId:bookIdText,categoryId:positiveIdText.describe("该账本的支出分类 ID"),money:positiveMoneySchema.describe(`本金，${moneyUnitDescription}`),fee:nonnegativeMoneySchema.describe(`全部期数总手续费，${moneyUnitDescription}`),periods:z.number().int().min(2).max(120).describe("期数 2 至 120"),time:financeTime,feeMethod,remainder,remark:financeRemark}),
    z.strictObject({action:z.literal("configure").describe("修改分期统计开关"),id:positiveIdText,expectedVersion:expectedVersionSchema,includeInStatistics:z.boolean().describe("本金计入统计"),feeInStatistics:z.boolean().describe("手续费计入统计")}),
    z.strictObject({action:z.literal("deleteUnused").describe("删除未生成账单的分期设置"),id:positiveIdText,expectedVersion:expectedVersionSchema}),
  ]).describe("分期操作，需持久回执，保留历史记录");
  server.registerTool("manage_installment", {
    description:"创建未来分期、修改统计开关或删除未执行设置，核验本金费用与余额，未来自动生成需届时复核",
    inputSchema:z.strictObject({command:installmentCommand}),outputSchema:z.record(z.string(),z.unknown()).describe("已核验分期设置及版本或删除结果"),annotations:{...writeAnnotations,destructiveHint:true},
  },async ({command},ctx)=>toolResult(async()=>service.manageInstallment(await userId(principal,store),command),ctx,principal,bindingTickets));
  server.registerTool("delete_unused_repeat_task", {
    description:"按版本删除尚未生成账单的自有周期设置，保留已有账单和余额",
    inputSchema:z.strictObject({taskId:positiveIdText,expectedVersion:expectedVersionSchema}),outputSchema:z.object({deleted:z.boolean().describe("删除已确认"),id:positiveIdText}),annotations:destructiveAnnotations,
  },async ({taskId,expectedVersion},ctx)=>toolResult(async()=>service.deleteUnusedRepeatTask(await userId(principal,store),taskId,expectedVersion),ctx,principal,bindingTickets));

  server.registerTool("export_bills", {
    description: "分页导出账单摘要为 CSV 或 JSON 内容，明确返回完整性和续页游标，不写入服务器任意文件路径",
    inputSchema: z.strictObject({format: z.union([z.literal("csv").describe("适合表格读取，保护公式及长整数 ID"), z.literal("json").describe("保留结构化摘要")]).describe("导出格式"),
      maxRows: z.number().int().min(1).max(10000).optional().default(1000).describe("本次最大行数，可能在完整分页边界提前结束，最多 10000 行"),
      bookId: bookIdText.optional(), allBooks: z.boolean().optional().describe("是否导出全部账本，与 bookId 互斥"),
      startTime: z.number().int().nonnegative().optional().describe("起始时间，Unix 秒，包含边界"), endTime: z.number().int().nonnegative().optional().describe("结束时间，Unix 秒，包含边界"),
      cursor: z.string().max(MAX_BILL_CURSOR_LENGTH).optional().describe("上次截断返回的续页游标，续页不再传账本或时间筛选"),
    }).refine(value => !(value.allBooks && value.bookId !== undefined), "allBooks 与 bookId 互斥")
      .refine(value => !value.cursor || [value.bookId, value.allBooks, value.startTime, value.endTime].every(v => v === undefined), "游标与筛选互斥")
      .refine(value => value.startTime === undefined || value.endTime === undefined || value.startTime <= value.endTime, "时间范围无效"),
    outputSchema: z.object({format: z.string().describe("输出格式"), rowCount: z.number().int().nonnegative().describe("本次实际行数"), complete: z.boolean().describe("是否已读到筛选范围末尾"), nextCursor: z.string().nullable().describe("未读完时的续页游标"), content: z.string().describe("导出内容，含私人账单信息，仅保存到私人目录")}),
    annotations: readAnnotations,
  }, async (input, ctx) => toolResult(async () => service.exportBills(await userId(principal, store), input), ctx, principal, bindingTickets));

  server.registerTool("create_repeat_task", {
    description: "从未来日期创建 CNY 收支、转账、还款或待报销周期任务，支持六种周期，核验可能提前生成的账单及余额",
    inputSchema: z.strictObject({
      type: z.union([z.literal(0).describe("支出"), z.literal(1).describe("收入"), z.literal(2).describe("转账"), z.literal(3).describe("信用卡还款"), z.literal(5).describe("待报销支出")]).describe("周期账单类型"),
      bookId: bookIdText, fromAssetId: positiveIdText.describe("收支资金账户或转出资产 ID"), targetAssetId: positiveIdText.optional().describe("转账或还款的转入资产 ID"),
      categoryId: positiveIdText.optional().describe("普通收支或待报销的分类 ID"),
      money: positiveMoneySchema.describe(`每次主金额，转账包含手续费，${moneyUnitDescription}`), fee: nonnegativeMoneySchema.optional().describe(`每次固定手续费，仅转账或还款支持，${moneyUnitDescription}`),
      remark: z.string().max(500).describe("周期备注"), startDate: z.iso.date().describe("当前账号时区未来起始日期 YYYY-MM-DD"),
      timeOfDay: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).describe("当前账号时区记账时刻 HH:mm"), schedule: repeatScheduleSchema,
    }),
    outputSchema: z.object({task: z.record(z.string(), z.unknown()).describe("已核验周期设置、版本与本次观察到的新账单 ID")}), annotations: writeAnnotations,
  }, async (input, ctx) => toolResult(async () => ({task: await service.createRepeatTask(await userId(principal, store), input)}), ctx, principal, bindingTickets));
  server.registerTool("update_repeat_task", {
    description: "按最新版本修改周期金额、费用、备注、时间或频率，保留账户、历史账单和任务关联，核验余额变化",
    inputSchema: z.strictObject({taskId: positiveIdText.describe("周期任务 ID"), expectedVersion: expectedVersionSchema,
      patch: z.strictObject({money: positiveMoneySchema.optional().describe(`新的每次主金额，${moneyUnitDescription}`), fee: nonnegativeMoneySchema.optional().describe(`新的固定手续费，${moneyUnitDescription}`),
        remark: z.string().max(500).optional().describe("新周期备注"), timeOfDay: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional().describe("新的当前账号时区 HH:mm"), schedule: repeatScheduleSchema.optional(),
      }).refine(value => Object.keys(value).length > 0, "patch 不能为空").meta({required: []}).describe("只修改明确提供的字段"),
    }), outputSchema: z.object({task: z.record(z.string(), z.unknown()).describe("已核验周期设置、版本与本次观察到的新账单 ID")}), annotations: writeAnnotations,
  }, async ({taskId, expectedVersion, patch}, ctx) => toolResult(async () => ({task: await service.updateRepeatTask(await userId(principal, store), taskId, expectedVersion, patch)}), ctx, principal, bindingTickets));

  server.registerTool("get_catalog_object", {
    description: "直接读取账本、资产或标签组及版本指纹，包含空标签组，用于修改前核对",
    inputSchema: z.strictObject({ kind: z.union([z.literal("book").describe("账本"), z.literal("asset").describe("资产"), z.literal("tagGroup").describe("标签组")]).describe("对象类型"),
      id: z.string().min(1).max(100).describe("对象原始 ID"), includeBalances: z.boolean().optional().default(false).describe("是否返回资产余额，只有明确需要时启用"),
    }),
    outputSchema: z.object({object: z.record(z.string(), z.unknown()).describe("公开对象字段"), version: expectedVersionSchema}),
    annotations: readAnnotations,
  }, async ({kind, id, includeBalances}, ctx) => toolResult(async () => service.getCatalogObject(await userId(principal, store), kind, id, includeBalances), ctx, principal, bindingTickets));
  server.registerTool("manage_catalog_object", {
    description: "创建账本或 CNY 现金及信用账户，修改基础资料和显示状态，标签组改名，删除自有空账本或零余额无引用资产，保留余额和已有关系",
    inputSchema: z.strictObject({ command: catalogCommandSchema }),
    outputSchema: z.record(z.string(), z.unknown()).describe("写后核验的公开对象及版本，或已删除对象 ID"),
    annotations: {...writeAnnotations, destructiveHint: true},
  }, async ({command}, ctx) => toolResult(async () => service.manageCatalog(await userId(principal, store), command), ctx, principal, bindingTickets));

  server.registerTool("upload_bill_image", {
    description: "上传并核验单帧 PNG 或 JPEG，需启用持久回执，返回存储证明及独立的内容核验结果",
    inputSchema: z.strictObject({ imageBase64: z.string().min(1).max(Math.ceil(MAX_IMAGE_BYTES / 3) * 4).describe("图片标准 Base64 内容，原文件最多 8 MiB，不接受路径、URL 或 data URL") }),
    outputSchema: z.object({ image: z.object({
      imageKey: z.string().describe("本账号上传的图片对象键"),
      sha256: z.string().describe("上传文件 SHA256"),
      storageVerified: z.boolean().describe("存储回执哈希是否符合上传内容"),
      fileVerified: z.boolean().describe("CDN 回读字节是否完全一致"),
      pixelsVerified: z.boolean().describe("按图片方向解码后的尺寸及像素是否完全一致"),
    }).describe("上传和回读结果，内容核验失败不代表存储上传失败") }),
    annotations: writeAnnotations,
  }, async ({ imageBase64 }, ctx) => toolResult(async () => ({ image: await service.uploadBillImage(await userId(principal, store), imageBase64) }), ctx, principal, bindingTickets));

  server.registerTool("set_bill_images", {
    description: "按已核验的上传请求关联账单附件，append 保留旧图，replace 显式替换，仅修改附件并回读原账单字段",
    inputSchema: z.strictObject({
      billId: positiveIdText.describe("目标账单 ID"),
      mode: z.union([z.literal("append").describe("保留旧图并按顺序追加"), z.literal("replace").describe("完整替换附件，空列表清除全部图片")]).describe("附件修改方式"),
      uploadRequestIds: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)).max(6).describe("本账号已完成内容核验的上传请求号列表，最多 6 张图片"),
    }),
    outputSchema: z.object({ bill: billSchema.describe("附件和其他字段已核验的账单") }),
    annotations: { ...writeAnnotations, destructiveHint: true },
  }, async (input, ctx) => toolResult(async () => ({ bill: await service.setBillImages(await userId(principal, store), input) }), ctx, principal, bindingTickets));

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
    "restore_bill_category",
    {
      description: "通过客户端批量分类协议恢复已核实的原分类，保留账单编号及图片，预期当前分类不符时拒绝",
      inputSchema: z.strictObject({
        billId: positiveIdText.describe("需恢复原分类的账单 ID"),
        categoryId: positiveIdText.describe("有依据的原分类 ID"),
        expectedCategoryId: positiveIdText.nullable().describe("预期当前分类 ID，无分类为 null"),
        asOrdinaryExpense: z.boolean().optional().default(false).describe("仅在用户明确允许可能改变交易类型后，以普通支出格式兼容提交旧利息分类，上游也可能保留原利息类型，保留编号、金额、日期及备注"),
      }),
      outputSchema: z.object({ bill: billSchema.describe("已确认恢复原分类的账单") }),
      annotations: writeAnnotations,
    },
    async (input, ctx) => toolResult(async () => ({ bill: await service.restoreBillCategory(await userId(principal, store), input) }), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "recover_debt_wallet",
    {
      description: "恢复借贷资产的原资金账户，保留借贷编号、金额、日期和结清状态，回读资产及服务端生成的原起始账单，默认仅预览",
      inputSchema: z.strictObject({
        billId: positiveIdText.describe("原借入或借出起始账单 ID"),
        oldAssetId: positiveIdText.describe("已删除的原资金账户 ID"),
        newAssetId: positiveIdText.describe("经确认的新资金账户 ID"),
        currency: z.string().refine(isCurrencySymbol).describe("已确认的币种"),
        dryRun: z.boolean().optional().default(true).describe("仅预览，false 才恢复借贷资金账户"),
      }),
      outputSchema: z.object({ dryRun: z.boolean().describe("是否仅预览"), bill: billSchema.describe("原借贷起始账单") }),
      annotations: writeAnnotations,
    },
    async (input, ctx) => toolResult(async () => service.recoverDebtWallet(await userId(principal, store), input), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "rebuild_reimbursement",
    {
      description: "用户明确允许更换编号后，逐条重建旧报销到账，保留原支出及到账日期、金额、备注、分类、图片和关系。执行前保存私人回执，失败必须刷新核查，不得重放",
      inputSchema: z.strictObject({
        reimbursementBillId: positiveIdText.describe("原报销到账子记录 ID"),
        oldAssetId: positiveIdText.describe("已删除的原收款资产 ID"),
        newAssetId: positiveIdText.describe("经确认的新收款资产 ID"),
        currency: z.string().refine(isCurrencySymbol).describe("已确认的收款币种"),
        confirmNewId: z.boolean().describe("用户明确允许到账子记录更换编号"),
        dryRun: z.boolean().optional().default(true).describe("仅预览，false 才删除原到账并重建"),
      }),
      outputSchema: z.object({
        dryRun: z.boolean().describe("是否仅预览"),
        previousBillId: positiveIdText.describe("原到账子记录 ID"),
        bill: billSchema.describe("拟恢复或已确认的新到账记录"),
      }),
      annotations: { ...writeAnnotations, destructiveHint: true },
    },
    async (input, ctx) => toolResult(async () => service.rebuildReimbursement(await userId(principal, store), input), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "discard_unused_wallet",
    {
      description: "清理恢复失败时产生的无账单钱包，需明确授权及预期余额。查询全部账本后，只要仍有关联账单就拒绝",
      inputSchema: z.strictObject({
        assetId: positiveIdText.describe("本次恢复产生且明确授权移除的钱包 ID"),
        expectedBalance: z.number().min(-MAX_MONEY).max(MAX_MONEY).describe("当前钱包预期余额"),
      }),
      outputSchema: z.object({ assetId: positiveIdText.describe("已确认移除的无账单钱包 ID") }),
      annotations: { ...writeAnnotations, destructiveHint: true },
    },
    async (input, ctx) => toolResult(async () => service.discardUnusedWallet(await userId(principal, store), input), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "restore_asset_balance",
    {
      description: "授权恢复历史账单后，条件式恢复已核实的资金/信用卡/充值资产余额，只改资产 money，不创建抵扣账单。不得用来掩盖未解释差额。当前余额与 expectedBalance 不符则拒绝",
      inputSchema: z.strictObject({
        assetId: positiveIdText.describe("明确授权恢复余额的资产 ID"),
        currency: z.string().refine(isCurrencySymbol).describe("已核实的资产币种"),
        expectedBalance: z.number().min(-MAX_MONEY).max(MAX_MONEY).describe("操作前预期余额，用于阻止覆盖后续变动"),
        balance: z.number().min(-MAX_MONEY).max(MAX_MONEY).describe("有依据且获授权恢复的余额"),
      }),
      outputSchema: z.object({
        assetId: positiveIdText.describe("已回读确认的资产 ID"),
        balance: z.number().describe("已回读确认的余额"),
      }),
      annotations: { ...writeAnnotations, idempotentHint: false },
    },
    async (input, ctx) => toolResult(async () => service.restoreAssetBalance(await userId(principal, store), input), ctx, principal, bindingTickets),
  );

  server.registerTool(
    "recover_asset_bills",
    {
      description: "明确授权后恢复已删除资产的账单关联，保留原 ID、图片与关系。默认仅预览。可从本机配置的只读备份恢复缺失转账/还款，不自动平账，写后须核对所有受影响余额，结果不明先刷新，禁止重放整批",
      inputSchema: z.strictObject({
        oldAssetId: positiveIdText.describe("已删除的原资产 ID"),
        newAssetId: positiveIdText.describe("同币种的新资产 ID"),
        billIds: z.array(positiveIdText).min(1).max(100).describe("本次明确授权的原始账单 ID"),
        currency: z.string().refine(isCurrencySymbol).describe("经核实的新旧资产币种"),
        backupPath: z.string().min(1).max(1024).optional().describe("配置恢复目录内的 SQLite 备份相对路径，省略时只修复现存账单"),
        dryRun: z.boolean().optional().default(true).describe("仅预览，false 才正式恢复"),
        recreateMissing: z.boolean().optional().default(false).describe("明确允许以新编号恢复已删除的转账或还款，保留备份内容，仍检查疑似重复"),
      }),
      outputSchema: z.object({
        dryRun: z.boolean().describe("是否仅预览"),
        bills: z.array(billSchema).describe("拟恢复或已回读确认的原账单"),
        skippedBillIds: z.array(positiveIdText).describe("已恢复且未重复写入的账单 ID"),
        replacements: z.array(z.object({
          previousBillId: positiveIdText.describe("备份中的原转账编号"),
          billId: positiveIdText.describe("已确认的新转账编号"),
        })).describe("明确允许新编号时的对应关系"),
      }),
      annotations: { ...writeAnnotations, idempotentHint: true },
    },
    async (input, ctx) => toolResult(async () => service.recoverAssetBills(await userId(principal, store), input), ctx, principal, bindingTickets),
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

  if (principal.role === "admin") registerAdminTools(server, store, principal, bindingTickets);
  return server;
}

const readAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;
const writeAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;
const destructiveAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
} as const;

/** 重新验证请求身份并返回已绑定的账号 ID。 */
async function userId(principal: AuthenticatedPat, store: DataStore): Promise<number> {
  return (await requireAccountPrincipal(principal, store)).accountId;
}

/** 注册仅超级管理员可调用的 PAT 管理工具。 */
function registerAdminTools(
  server: McpServer,
  store: DataStore,
  principal: AuthenticatedPat,
  bindingTickets: BindingTicketManager,
): void {
  server.registerTool(
    "list_pats",
    {
      description: "列出全部超级管理员和普通用户 PAT",
      inputSchema: z.strictObject({}).meta({ required: [] }),
      outputSchema: z.object({ results: z.array(patMetadataSchema).describe("PAT 元数据列表，不包含 Token") }),
      annotations: readAnnotations,
    },
    async (_input, ctx) => toolResult(async () => {
      requireAdmin(principal);
      return { results: (await store.listPats()).map(publicPatMetadata) };
    }, ctx, principal, bindingTickets),
  );

  server.registerTool(
    "create_pat",
    {
      description: "创建可选关联已有钱迹账号的普通用户 PAT，完整 PAT 仅在创建响应中返回一次，此后不可再查",
      inputSchema: z.strictObject({
        remark: z.string().min(1).max(100).describe("用于识别 PAT 用途或持有人的备注"),
        accountId: z.number().int().positive().nullable().optional()
          .describe("要关联的已有钱迹账号内部标识，null 表示暂不绑定"),
        expiresAt: z.number().int().positive().nullable().optional()
          .describe("过期时间，Unix 秒，省略时默认 90 天后，null 表示永不过期"),
      }),
      outputSchema: z.object({
        pat: createdPatSchema.describe("新创建的 PAT"),
        message: z.string().describe("新 PAT 的用户交付模板"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ remark, accountId, expiresAt: inputExpiresAt }, ctx) => toolResult(async () => {
      requireAdmin(principal);
      const now = Math.floor(Date.now() / 1000);
      const expiresAt = inputExpiresAt === undefined ? now + 90 * 24 * 60 * 60 : inputExpiresAt;
      if (expiresAt !== null && expiresAt <= now) {
        throw new AppError("INVALID_PAT_EXPIRY", "PAT 过期时间必须晚于当前时间");
      }
      const pat = await store.createPat(remark, expiresAt, accountId ?? null);
      const created = publicCreatedPat(pat);
      return {
        pat: created,
        message: "请将 pat.token 原样填入下方模板的代码块后，只向用户返回填入后的内容，不要省略、改写、重排或补充说明，不要输出本段提示\n\n钱迹 PAT 已生成，请立即保存，完整 PAT 仅显示一次\n\n```\n{pat.token}\n```",
      };
    }, ctx, principal, bindingTickets),
  );

  server.registerTool(
    "delete_pat",
    {
      description: "永久删除普通用户 PAT，并在关联账号不再被其他 PAT 使用时删除其本地数据，超级管理员 PAT 不可通过本工具删除",
      inputSchema: z.strictObject({ id: z.number().int().positive().describe("要永久删除的普通用户 PAT 内部标识") }),
      outputSchema: z.object({
        deleted: z.literal(true).describe("PAT 已删除"),
        id: z.number().int().positive().describe("已删除的 PAT 内部标识"),
        accountDataDeleted: z.boolean().describe("是否因关联账号不再被其他 PAT 使用而删除其全部本地数据"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }, ctx) => toolResult(async () => {
      requireAdmin(principal);
      const result = await store.deletePat(id);
      if (!result) throw new AppError("PAT_NOT_FOUND", "普通用户 PAT 不存在", 404);
      return { deleted: true as const, id, accountDataDeleted: result.localDataDeleted };
    }, ctx, principal, bindingTickets),
  );
}

/** 构造不包含明文令牌的公开 PAT 元数据。 */
function publicPatMetadata(pat: PatRecord): z.infer<typeof patMetadataSchema> {
  return {
    id: pat.id,
    accountId: pat.accountId,
    uid: pat.uid,
    role: pat.role,
    remark: pat.remark,
    expiresAt: pat.expiresAt,
    createdAt: pat.createdAt,
  };
}

/** 构造一次性包含明文令牌的 PAT 创建结果。 */
function publicCreatedPat(pat: PatRecord): z.infer<typeof createdPatSchema> {
  return { ...publicPatMetadata(pat), token: pat.token };
}

/** 执行业务工具并统一处理结构化结果、连接引导和安全错误。 */
async function toolResult<T extends object>(
  action: () => Promise<T>,
  ctx: ServerContext | undefined,
  principal: AuthenticatedPat,
  bindingTickets: BindingTicketManager,
  project?: (output: T) => {
    structured: object;
    image?: Extract<CallToolResult["content"][number], { type: "image" }>;
  },
): Promise<CallToolResult | InputRequiredResult> {
  try {
    const output = await action();
    const { structured, image } = project?.(output) ?? { structured: output };
    const content: CallToolResult["content"] = [{ type: "text", text: JSON.stringify(structured) }];
    if (image) content.push(image);
    return {
      content,
      structuredContent: structured as Record<string, unknown>,
    };
  } catch (error) {
    if (
      ctx &&
      error instanceof AppError &&
      ["QIANJI_ACCOUNT_NOT_BOUND", "QIANJI_TOKEN_INVALID"].includes(error.code)
    ) {
      const tokenExpired = error.code === "QIANJI_TOKEN_INVALID";
      const response = ctx.mcpReq.inputResponses?.connect_qianji;
      const action = response && typeof response === "object" && "action" in response
        ? response.action
        : undefined;
      if (action === "decline" || action === "cancel") {
        return errorToolResult(new AppError("QIANJI_CONNECTION_CANCELLED", "钱迹账号连接未完成"));
      }
      if (action === "accept") {
        return errorToolResult(new AppError(
          error.code,
          `${tokenExpired ? "重新绑定" : "绑定"}尚未生效，请确认连接页面已显示成功后重试`,
          error.httpStatus,
        ));
      }
      const link = issueConnectionLink(principal, bindingTickets);
      const request = {
        message: tokenExpired
          ? `钱迹登录状态已失效，请重新连接后返回原操作\n\n${link.message}`
          : `请连接钱迹账号后返回原操作\n\n${link.message}`,
        url: link.url,
      };
      if (!ctx.mcpReq.envelope) {
        // 部分旧客户端只展示顶层 JSON-RPC 错误，因此同时在消息中携带连接地址。
        throw new UrlElicitationRequiredError(
          [{ ...request, mode: "url", elicitationId: randomUUID() }],
          request.message,
        );
      }
      return inputRequired({
        inputRequests: {
          connect_qianji: inputRequired.elicitUrl(request),
        },
      });
    }
    return errorToolResult(error);
  }
}

/** 复用同一 ticket 管理器签发用户可直接打开的一次性连接链接。 */
function issueConnectionLink(
  principal: AuthenticatedPat,
  bindingTickets: BindingTicketManager,
): { url: string; expiresAt: number; message: string } {
  const connectUrl = new URL("/connect", principal.resource);
  const bindingTicket = bindingTickets.issue(principal.patId);
  connectUrl.searchParams.set("ticket", bindingTicket.token);
  const expiryTime = bindingExpiryFormatter.format(bindingTicket.expiresAtMs);
  const url = connectUrl.href;
  return {
    url,
    expiresAt: Math.floor(bindingTicket.expiresAtMs / 1000),
    message: `钱迹绑定链接已生成：[点击绑定钱迹](${url})\n\n有效期至 **${expiryTime}（北京时间）**，只能使用一次！\n\n若链接被内置浏览器拦截，请复制以下完整地址到系统浏览器：\n\n\`\`\`\n${url}\n\`\`\``,
  };
}

/** 将未知异常转换为不泄露内部信息的 MCP 工具错误。 */
function errorToolResult(error: unknown): CallToolResult {
  const safe = safeError(error);
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: { code: safe.code, message: safe.message } }) }],
  };
}
