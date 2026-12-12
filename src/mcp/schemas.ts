import * as z from "zod/v4";

import {
  isCurrencySymbol,
  MAX_JAVA_LONG_ID_LENGTH,
  OPTIONAL_POSITIVE_ID_PATTERN,
  PARENT_ID_PATTERN,
  POSITIVE_ID_PATTERN,
} from "../ids.ts";
import {
  MAX_CATEGORY_NAME_LENGTH,
  MAX_MONEY,
  MAX_SEARCH_KEYWORD_LENGTH,
  MAX_TAG_NAME_LENGTH,
  TAG_COLOR_PATTERN,
} from "../bill-rules.ts";

export const positiveIdText = z.string().regex(POSITIVE_ID_PATTERN).max(MAX_JAVA_LONG_ID_LENGTH)
  .describe("ID");
export const optionalAssetIdInputText = positiveIdText.nullable();
export const parentIdText = z.string().regex(PARENT_ID_PATTERN).max(MAX_JAVA_LONG_ID_LENGTH)
  .describe("父分类 ID");
export const bookIdText = z.string().regex(OPTIONAL_POSITIVE_ID_PATTERN).max(MAX_JAVA_LONG_ID_LENGTH)
  .describe("账本 ID，\"-1\" 表示默认账本");
export const defaultBookIdText = bookIdText.optional().meta({
  description: "账本 ID，\"-1\" 表示默认账本",
  default: "-1",
});
export const simpleBillTypeSchema = z.union([
  z.literal(0).describe("支出"),
  z.literal(1).describe("收入"),
]).describe("账单类型");
export const knownBillTypeSchema = z.union([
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
export const billFlagOutputSchemas = {
  excludeFromIncomeExpense: z.boolean().describe("是否不计入收支统计，对应钱迹 APP 的“不计收支”选项"),
  excludeFromBudget: z.boolean().describe("是否不计入预算，对应钱迹 APP 的“不计预算”选项"),
};
export const billFlagCreateSchemas = {
  excludeFromIncomeExpense: z.boolean().optional().default(false)
    .describe("是否不计入收支统计"),
  excludeFromBudget: z.boolean().optional().default(false)
    .describe("是否不计入预算"),
};
export const billFlagPatchSchemas = {
  excludeFromIncomeExpense: z.boolean().optional()
    .describe("新的不计收支状态"),
  excludeFromBudget: z.boolean().optional()
    .describe("新的不计预算状态"),
};
export const opaqueIdText = z.string().min(1);
export const tagIdsSchema = z.array(opaqueIdText).max(100).describe("标签 ID 列表");
export const writeTagIdsSchema = z.array(opaqueIdText).max(8)
  .refine((ids) => new Set(ids).size === ids.length, "标签 ID 不能重复")
  .meta({ uniqueItems: true });
// 部分 MCP 调用层会用 IEEE-754 直接判断 multipleOf: 0.01，导致 0.28 等合法金额被误拒
// 最多两位小数继续由 bill-rules.ts 的唯一金额校验入口保证
export const positiveMoneySchema = z.number().finite().positive().max(MAX_MONEY);
export const nonnegativeMoneySchema = z.number().finite().nonnegative().max(MAX_MONEY);
export const expectedVersionSchema = z.string().regex(/^[a-f0-9]{64}$/).describe("最新对象查询返回的版本指纹，变化时拒绝写入");
export const repeatScheduleSchema = z.strictObject({
  type: z.union([
    z.literal("day").describe("每天"),
    z.literal("week").describe("每周指定星期"),
    z.literal("month").describe("每月指定日期"),
    z.literal("year").describe("每年指定月日"),
    z.literal("workday").describe("钱迹法定工作日"),
    z.literal("bystep").describe("每隔指定天数"),
  ]).describe("周期类型"),
  values: z.array(z.union([
    z.number().int().describe("周、月或间隔天数"),
    z.string().describe("每年周期的 MM-DD"),
  ])).max(366).optional().describe("周为 1 至 7，月为 1 至 31，年为 MM-DD，间隔为单个 1 至 3650，day 和 workday 省略"),
}).describe("钱迹原生周期规则，不等同于基金交易日");

export const catalogPatchIdentity = {
  id: z.string().min(1).max(100).describe("目录对象 ID，使用对应查询原值"),
  expectedVersion: expectedVersionSchema,
};

export const catalogCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("createBook").describe("创建账本"),
    name: z.string().trim().min(1).max(15).describe("新账本名称，最多 15 个字符"),
  }),
  z.strictObject({
    action: z.literal("updateBook").describe("修改账本"),
    ...catalogPatchIdentity,
    name: z.string().trim().min(1).max(15).optional().describe("新账本名称"),
    visible: z.boolean().optional().describe("显示或隐藏，与名称分开修改"),
  }),
  z.strictObject({
    action: z.literal("createAsset").describe("创建 CNY 现金或信用账户"),
    name: z.string().trim().min(1).max(40).describe("资产名称"),
    kind: z.union([
      z.literal("cash").describe("现金账户"),
      z.literal("credit").describe("信用账户"),
    ]).describe("资产类型"),
    balance: z.number().finite().min(-MAX_MONEY).max(MAX_MONEY).describe("明确的初始余额，CNY 元，信用负债使用负数"),
    includeInTotal: z.boolean().describe("是否计入总资产"),
    statementDay: z.number().int().min(1).max(31).optional().describe("信用账户必填的每月账单日，1 至 31 日"),
    paymentDay: z.number().int().min(1).max(31).optional().describe("信用账户必填的每月固定还款日，1 至 31 日"),
  }),
  z.strictObject({
    action: z.literal("updateAsset").describe("修改资产基础资料"),
    ...catalogPatchIdentity,
    name: z.string().trim().min(1).max(40).optional().describe("新资产名称"),
    remark: z.string().max(500).optional().describe("新备注"),
    includeInTotal: z.boolean().optional().describe("是否计入总资产"),
    visible: z.boolean().optional().describe("显示或隐藏，须与其他字段分开修改"),
  }),
  z.strictObject({
    action: z.literal("renameTagGroup").describe("标签组改名"),
    ...catalogPatchIdentity,
    name: z.string().trim().min(1).max(10).describe("新标签组名称，保留组内标签"),
  }),
  z.strictObject({
    action: z.literal("deleteEmpty").describe("删除无账单、周期及分期引用的自有空对象"),
    ...catalogPatchIdentity,
    kind: z.union([
      z.literal("book").describe("自有空账本"),
      z.literal("asset").describe("零余额无引用资产"),
    ]).describe("删除对象类型"),
  }),
]).describe("明确的目录管理操作，修改须提供最新版本指纹");
export const currencySymbolSchema = z.string().min(1)
  .refine(isCurrencySymbol, "币种标识不能为空")
  .describe("币种标识");
export const searchKeywordSchema = z.string().max(MAX_SEARCH_KEYWORD_LENGTH).trim().min(1);
export const repaymentRuleTypeSchema = z.union([
  z.literal("dayOfMonth").describe("每月固定还款日"),
  z.literal("daysAfterStatement").describe("账单日后若干天"),
]).describe("还款规则类型");
export const debtDirectionSchema = z.union([
  z.literal("borrowed").describe("借入"),
  z.literal("lent").describe("借出"),
]).describe("借贷方向");
export const debtStatusSchema = z.union([
  z.literal("active").describe("进行中"),
  z.literal("ended").describe("已结束"),
]).describe("借贷状态");
export const tagMatchSchema = z.union([
  z.literal("any").describe("匹配任一标签"),
  z.literal("all").describe("匹配全部标签"),
]).describe("标签匹配方式");
export const billSortSchema = z.union([
  z.literal("timeDesc").describe("按账单时间倒序"),
  z.literal("timeAsc").describe("按账单时间正序"),
  z.literal("moneyDesc").describe("按账单金额倒序"),
  z.literal("moneyAsc").describe("按账单金额正序"),
]).describe("账单排序方式");
export const statisticsUnitSchema = z.union([
  z.literal("day").describe("日"),
  z.literal("month").describe("月"),
  z.literal("year").describe("年"),
]).describe("统计期间单位");
export const billSourceNameSchema = z.union([
  z.literal("manual").describe("手动记账"),
  z.literal("repeatTask").describe("周期任务"),
  z.literal("import").describe("导入记账"),
  z.literal("installment").describe("分期记账"),
  z.literal("automatic").describe("自动记账"),
  z.literal("unknown").describe("未知来源"),
]).describe("账单来源名称");
export const patRoleSchema = z.union([
  z.literal("admin").describe("超级管理员"),
  z.literal("user").describe("普通用户"),
]).describe("PAT 角色");
export const registrationMethodSchema = z.enum(["手机号", "微博", "QQ", "邮箱", "微信", "Apple ID", "华为账号"])
  .describe("注册方式");
export const vipTypeSchema = z.union([
  z.literal("未开通").describe("没有会员权益"),
  z.literal("试用").describe("临时体验会员权益"),
  z.literal("单月VIP").describe("有效期为一个月的会员"),
  z.literal("6个月VIP").describe("有效期为六个月的会员"),
  z.literal("年VIP").describe("有效期为一年的会员"),
  z.literal("终身VIP").describe("永久有效的会员"),
  z.literal("VIP").describe("上游未细分的有效会员类型"),
]).describe("VIP 类型");
export const bookVisibilitySchema = z.union([
  z.literal(1).describe("可见"),
  z.literal(0).describe("隐藏"),
]).describe("账本可见状态");
export const bookExpiredSchema = z.union([
  z.literal(1).describe("成员账本已过期"),
  z.literal(0).describe("未标记过期"),
]).describe("账本过期状态");
export const categoryTypeSchema = z.union([
  z.literal(0).describe("支出分类"),
  z.literal(1).describe("收入分类"),
]).describe("分类类型");
export const categoryLevelSchema = z.union([
  z.literal(1).describe("一级分类"),
  z.literal(2).describe("二级分类"),
]).describe("分类层级");
export const tagStatusSchema = z.union([
  z.literal(1).describe("正常"),
  z.literal(2).describe("归档"),
]).describe("标签状态");
export const assetStatusSchema = z.union([
  z.literal(-1).describe("无状态"),
  z.literal(0).describe("正常"),
  z.literal(1).describe("债务或借贷已结束"),
  z.literal(2).describe("已隐藏"),
]).describe("资产状态");
export const moneyUnitDescription = "使用币种主单位，不使用分、美分等最小货币单位，例如 CNY 8100 表示 8100 元，USD 63 表示 63 美元，JPY 500 表示 500 日元";
export const billInputMoneyDescription = `默认使用所选资产币种，传 currencyConversion.sourceCurrency 时使用该来源币种，未选择资产且未指定来源币种时使用钱迹本位币，${moneyUnitDescription}`;
export const adjustmentMoneyDescription = "对应钱迹 APP 主金额输入框：普通支出实际扣款为 money - discount，转账手续费场景转出 money、转入 money - fee，转账优惠场景转出 money - discount、转入 money";
export const billAdjustmentMoneyDescription = `${adjustmentMoneyDescription}，${billInputMoneyDescription}`;
export const sourceAssetMoneyDescription = `使用转出资产币种，${moneyUnitDescription}`;
export const transferMoneyDescription = `${adjustmentMoneyDescription}，${sourceAssetMoneyDescription}`;
export const transferEndpointDescription = "转出与转入资产必须不同，信用卡还款的转入资产必须是信用账户，债务或借贷资产不能作为转出或转入资产";
export const sourceBillMoneyDescription = `使用源账单币种，${moneyUnitDescription}`;
export const conversionTargetAmountDescription = "目标资产币种金额，目标币种等于本位币时与 baseAmount 同时传入则必须相等";
export const conversionBaseAmountDescription = "本位币金额，目标币种等于本位币时与 targetAmount 同时传入则必须相等";
export const patchConversionDescription = "新的跨币种换算信息，省略时资产不变则保持已保存换算并随金额按比例缩放，变更资产时按当前币种目录重算";
export const billAssetIdDescription = "主关联资产 ID，用于收支、退款、报销入账和借贷资金账户，没有主关联资产时为 null";
export const billFromIdDescription = "来源关联资产 ID，用于转账、信用卡还款和部分借贷流水，上游未返回时省略";
export const billTargetIdDescription = "目标关联资产 ID，用于转账、信用卡还款和部分借贷流水，上游未返回时省略";

export const bookSchema = z.object({
  bookId: bookIdText.describe("账本 ID"),
  name: z.string().describe("账本名称"),
  visible: bookVisibilitySchema,
  type: z.number().int().describe("钱迹动态下发的账本模板类型代码"),
  memberCount: z.number().int().describe("账本成员数量，单位为人"),
  expired: bookExpiredSchema,
});
export const bookMemberSchema = z.object({
  userId: z.string().min(1).describe("账本成员用户 ID，可直接用于账单和统计的 memberIds 筛选"),
  name: z.string().describe("账本成员名称"),
});
export const assetSchema = z.object({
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
export const assetGroupSchema = z.object({
  name: z.string().describe("资产分组名称，分组标题不可用于账单资产 ID"),
  children: z.array(assetSchema).describe("组内资产列表"),
});
export const categoryFields = {
  id: positiveIdText.describe("分类 ID"),
  name: z.string().describe("分类名称"),
  type: categoryTypeSchema,
  level: categoryLevelSchema,
  parentId: parentIdText.describe("父分类 ID，-1 或 0 表示无父分类"),
};
export const categoryChildSchema = z.object(categoryFields);
export const categorySchema = z.object({
  ...categoryFields,
  children: z.array(categoryChildSchema).describe("直属二级分类，没有二级分类时为空数组"),
});
export const categoryNameText = z.string().trim().min(1).max(MAX_CATEGORY_NAME_LENGTH)
  .describe("分类名称");
export const tagNameText = z.string().trim().min(1).max(MAX_TAG_NAME_LENGTH)
  .describe("标签名称");
export const tagColorText = z.string().trim().regex(TAG_COLOR_PATTERN)
  .describe("标签颜色，六位十六进制色值，如 \"ff0000\"");
export const createdTagGroupSchema = z.object({
  groupId: opaqueIdText.describe("标签组 ID，不透明非空字符串"),
  name: z.string().describe("标签组名称"),
});
export const categoryIconSchema = z.object({
  group: z.string().describe("图标分组标识"),
  groupName: z.string().describe("图标分组名称"),
}).passthrough();
export const tagSchema = z.object({
  id: z.string().min(1).describe("标签 ID，不透明非空字符串"),
  name: z.string().describe("标签名称"),
  status: tagStatusSchema,
});
export const tagGroupSchema = z.object({
  groupId: z.string().describe("标签组 ID，不透明字符串，空字符串表示默认组，不可作为账单标签 ID"),
  name: z.string().describe("标签组名称，默认组名称可能为空，分组标题不可选择"),
  children: z.array(tagSchema).describe("组内标签列表"),
});
export const billRelationshipSchemas = {
  refundSourceBillId: positiveIdText.optional().describe("退款来源账单 ID，仅退款子账单返回"),
  refundRelationUnavailable: z.literal(true).optional().describe("仅存在旧退款标记，需要在钱迹 App 核对"),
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
export const currencyConversionSchema = z.object({
  sourceCurrency: currencySymbolSchema.describe("用户原始记账或转出金额使用的币种标识"),
  sourceAmount: z.number().describe("用户输入的来源币种主金额，手续费或优惠由账单自身字段解释"),
  targetCurrency: currencySymbolSchema.optional().describe("入账资产或转入资产使用的目标币种标识，没有目标资产时省略"),
  targetAmount: z.number().optional().describe("写入目标资产的换算金额，仅在 targetCurrency 存在时返回"),
  baseCurrency: currencySymbolSchema.optional().describe("该账单写入时的钱迹账户本位币标识，APK 省略与来源币种重复的本位信息时省略"),
  baseAmount: z.number().optional().describe("该账单写入时保存的本位币金额，与 baseCurrency 同时出现，历史统计不按最新价格重算"),
}).describe("账单写入时保存的完整跨币种结果，同币种且钱迹未生成 extra.curr 时整体省略");
export const billAttributionSchemas = {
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
export const billFields = {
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
export const billSummarySchema = z.object({
  ...billFields,
  tagIds: z.array(z.string()).describe("标签 ID 列表"),
});
export const billSchema = z.object({
  ...billFields,
  createTime: z.number().int().describe("账单创建时间，Unix 秒"),
  imageUrls: z.array(z.url()).describe("账单附件图片的 HTTPS 原图地址，按原顺序返回，无图片时为空数组，读取图片时不要发送 MCP PAT 或钱迹登录凭据"),
  updateTime: z.number().int().optional().describe("账单更新时间，Unix 秒"),
  tagIds: z.array(z.string()).optional().describe("标签 ID 列表"),
});
export const patMetadataSchema = z.object({
  id: z.number().int().positive().describe("PAT 内部标识"),
  accountId: z.number().int().positive().nullable().describe("关联钱迹账号的内部标识，null 表示未绑定"),
  uid: z.string().nullable().describe("关联的钱迹用户 ID，null 表示未绑定"),
  role: patRoleSchema,
  remark: z.string().describe("用于识别 PAT 的备注"),
  expiresAt: z.number().int().positive().nullable().describe("PAT 过期时间，Unix 秒，null 表示永不过期"),
  createdAt: z.number().int().positive().describe("PAT 创建时间，Unix 秒"),
});
export const createdPatSchema = patMetadataSchema.extend({
  token: z.string().describe("新创建且仅本次返回的完整明文 PAT"),
});
export const userInfoFields = {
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

export const billCurrencyInputSchema = z.strictObject({
  sourceCurrency: currencySymbolSchema.describe("普通账单的来源币种标识"),
  targetAmount: nonnegativeMoneySchema.optional().describe(conversionTargetAmountDescription),
  baseAmount: nonnegativeMoneySchema.optional().describe(conversionBaseAmountDescription),
});
export const derivedCurrencyInputSchema = z.strictObject({
  targetAmount: nonnegativeMoneySchema.optional().describe(conversionTargetAmountDescription),
  baseAmount: nonnegativeMoneySchema.optional().describe(conversionBaseAmountDescription),
}).refine((value) => value.targetAmount !== undefined || value.baseAmount !== undefined, "currencyConversion 至少包含 targetAmount 或 baseAmount")
  .meta({ required: [] });
export const userInfoSchema = z.discriminatedUnion("isVip", [
  z.strictObject({
    ...userInfoFields,
    isVip: z.literal(true).describe("有效 VIP"),
  }),
  z.strictObject({
    ...userInfoFields,
    isVip: z.literal(false).describe("非有效 VIP"),
  }),
]);

export const createInput = z.strictObject({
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
export const patchSchema = z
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

export const createTransferInput = z.strictObject({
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
export const transferPatchSchema = z.strictObject({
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
export const refundFields = {
  money: positiveMoneySchema.describe(`退款金额，${sourceBillMoneyDescription}`),
  time: z.number().int().nonnegative().optional().describe("退款发生时间，Unix 秒，创建时省略则使用服务器当前时间与源账单时间加 1 秒的较大值"),
  assetId: optionalAssetIdInputText.optional().describe("退款入账资产 ID，省略时使用源账单资产，null 表示不指定资产"),
  remark: z.string().max(500).optional().describe("退款备注"),
  tagIds: writeTagIdsSchema.optional().describe("退款标签 ID 列表"),
  currencyConversion: derivedCurrencyInputSchema.optional()
    .describe("退款的跨币种换算信息"),
};
export const refundPatchSchema = z.strictObject({
  money: refundFields.money.optional().describe(`新的退款金额，${sourceBillMoneyDescription}`),
  time: refundFields.time.describe("新的退款发生时间，Unix 秒"),
  assetId: refundFields.assetId.describe("新的退款入账资产 ID，null 表示清除资产"),
  remark: refundFields.remark.describe("新的退款备注"),
  tagIds: refundFields.tagIds.describe("完整替换后的退款标签 ID 列表，空数组表示清除"),
  currencyConversion: refundFields.currencyConversion
    .describe("新的退款跨币种换算信息"),
}).refine((patch) => Object.keys(patch).length > 0, "patch 不能为空").meta({ required: [] });
export const debtAccountSchema = z.object({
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

export const statisticsRangeSchema = z.discriminatedUnion("kind", [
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
export const statisticsSummarySchema = z.object({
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
export const categoryStatSchema: z.ZodType = z.lazy(() => z.object({
  categoryId: positiveIdText.optional().describe("真实分类 ID，特殊债务利息行省略"),
  billType: z.number().int().optional().describe("特殊类型行的钱迹账单类型，普通分类省略"),
  name: z.string().describe("分类名称或特殊账单类型名称"),
  amount: z.number().describe("分类总金额，一级分类包含 children"),
  directAmount: z.number().describe("直接记在该分类上的金额，一级分类不含子分类金额"),
  percentage: z.number().min(0).describe("占对应总收入或总支出的比例，分母为 0 时为 0"),
  children: z.array(categoryStatSchema).describe("直属二级分类，按金额降序，没有时为空数组"),
}));
export const statisticsOutputSchema = z.object({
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

export const budgetPeriodInputSchema = z.discriminatedUnion("kind", [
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
export const budgetRangeFields = {
  startTime: z.number().int().describe("实际预算期间起点，Unix 秒，包含边界"),
  endTime: z.number().int().describe("实际预算期间终点，Unix 秒，包含边界"),
  timezoneOffsetSeconds: z.number().describe("期间起点的 UTC 偏移秒数"),
  timeZone: z.string().describe("预算自然日的 IANA 时区"),
};
export const budgetTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("total").describe("总预算") }),
  z.strictObject({ kind: z.literal("category").describe("分类预算"), categoryId: positiveIdText.describe("本账本的支出分类 ID") }),
]).describe("预算设置目标");
export const budgetPeriodOutputSchema = z.discriminatedUnion("kind", [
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
export const budgetSpendingScopeSchema = z.union([
  z.literal("allExpenses").describe("总预算严格高于分类预算总额时统计全部支出及转账或还款手续费"),
  z.literal("budgetedCategories").describe("未单独设置更高总预算时只统计已有预算分类下的支出"),
]).describe("预算消耗范围");
export const budgetCategoryFields = {
  categoryId: positiveIdText.describe("预算分类 ID"),
  name: z.string().describe("预算分类名称"),
  limit: z.number().nonnegative().describe("分类有效限额，一级分类取自身限额与直属预算子分类限额之和的较大值，二级分类使用自身限额"),
  used: z.number().nonnegative().describe("该分类已消耗金额，一级分类包含直属子分类，普通支出和借入利息支出扣除退款，待报销源账单扣除退款与报销入账，同时排除不计预算金额"),
  remaining: z.number().describe("分类剩余额度，固定为 limit - used，负数表示超支"),
  billCount: z.number().int().nonnegative().describe("该分类范围内的支出、借入利息支出和待报销源账单笔数，单位为条，零消耗及不计预算账单仍计入"),
};
export const budgetCategoryChildSchema = z.object({
  ...budgetCategoryFields,
  children: z.array(z.never()).max(0).describe("二级分类没有下级分类，固定为空数组"),
});
export const budgetCategorySchema = z.object({
  ...budgetCategoryFields,
  children: z.array(budgetCategoryChildSchema).describe("已设置预算的直属二级分类，没有时为空数组"),
});
export const budgetSummarySchema = z.object({
  spendingScope: budgetSpendingScopeSchema,
  limit: z.number().nonnegative().describe("有效预算总额，取总预算与按父子分类去重后的分类预算总额较大值"),
  used: z.number().nonnegative().describe("预算已消耗金额，按 spendingScope 使用全部预算支出及转账或还款手续费，或只使用已有预算分类支出"),
  remaining: z.number().describe("预算剩余额度，固定为 limit - used，负数表示超支"),
  excludedFromBudgetAmount: z.number().nonnegative().describe("标记为不计预算的普通支出、借入利息支出和待报销源账单金额，已扣除退款和报销入账且不计入 used，转账、还款及其手续费不计入此字段"),
  dailyAverageBudget: z.number().nonnegative().describe("期间日均预算，固定为 limit 除以实际预算期间包含未来日期在内的全部日历日数"),
  remainingDailyAverage: z.number().nonnegative().optional().describe("当前月尚未超支时的剩余日均预算，固定为 remaining 除以包含当天在内的剩余日历日数，其他期间省略"),
});
export const budgetOutputSchema = z.object({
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

