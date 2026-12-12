import {
  billExtra,
  MAX_BILL_CURSOR_LENGTH,
  MAX_MONEY,
  MAX_SEARCH_KEYWORD_LENGTH,
  normalizeAssetId,
  normalizeCategoryId,
  publicUserId,
  tagIdsFrom,
  type ListBillsInput,
} from "./bill-rules.ts";
import { AppError } from "./errors.ts";
import {
  isCurrencySymbol,
  isOptionalPositiveLongId,
  isPositiveLongId,
} from "./ids.ts";
import { publicCurrencyConversion, publicMoney } from "./qianji-mappers.ts";

export const KNOWN_BILL_TYPES = new Set([0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 20, 21, 22]);

export interface CursorPayload {
  v: 2;
  accountId: number;
  time: number;
  id: string;
  bookId?: string;
  startTime?: number;
  endTime?: number;
  createStartTime?: number;
  createEndTime?: number;
  type?: number;
  categoryId?: string;
  tagId?: string;
  remarkKeyword?: string;
  assetId?: string;
  fromAssetId?: string;
  targetAssetId?: string;
  limit: number;
}

export interface AdvancedCursorPayload {
  v: 3;
  accountId: number;
  offset: number;
  filters: Omit<ListBillsInput, "cursor" | "limit">;
  limit: number;
}

/** 校验并修剪币种标识。 */
export function normalizeCurrencySymbol(value: string, label: string): string {
  const symbol = value.trim();
  if (!isCurrencySymbol(symbol)) throw new AppError("INVALID_CURRENCY", `${label}不能为空`);
  return symbol;
}

/** 将受账号和筛选条件约束的分页状态编码为连续十六进制游标。 */
export function encodeCursor(cursor: CursorPayload): string {
  return `c_${Buffer.from(JSON.stringify(cursor)).toString("hex")}`;
}

export function encodeAdvancedCursor(cursor: AdvancedCursorPayload): string {
  return `c3_${Buffer.from(JSON.stringify(cursor)).toString("hex")}`;
}

/** Do not log SyntaxError.message: runtimes may include private cursor contents. */
function invalidCursor(error: unknown): AppError {
  if (error instanceof SyntaxError) console.error("账单分页游标解析失败：INVALID_CURSOR_JSON");
  return new AppError("INVALID_CURSOR", "账单分页游标无效");
}

function decodeCursorJson(cursor: string, prefix: "c_" | "c3_"): unknown {
  const encoded = cursor.slice(prefix.length);
  if (
    !cursor.startsWith(prefix) ||
    cursor.length > MAX_BILL_CURSOR_LENGTH ||
    encoded.length % 2 !== 0 ||
    !/^[0-9a-f]+$/.test(encoded)
  ) {
    throw new Error();
  }
  return JSON.parse(Buffer.from(encoded, "hex").toString("utf8"));
}

export function decodeAdvancedCursor(cursor: string, accountId: number): AdvancedCursorPayload {
  try {
    const value = decodeCursorJson(cursor, "c3_") as Partial<AdvancedCursorPayload>;
    if (
      value.v !== 3 ||
      value.accountId !== accountId ||
      !Number.isInteger(value.offset) ||
      value.offset! < 0 ||
      !Number.isInteger(value.limit) ||
      value.limit! < 1 ||
      value.limit! > 100 ||
      !validAdvancedCursorFilters(value.filters)
    ) {
      throw new Error();
    }
    return { ...value, filters: normalizeAdvancedBillFilters(value.filters) } as AdvancedCursorPayload;
  } catch (error) {
    throw invalidCursor(error);
  }
}

/** 解码并完整校验分页游标，防止跨账号或非法筛选状态复用。 */
export function decodeCursor(cursor: string, accountId: number): CursorPayload {
  try {
    const value = decodeCursorJson(cursor, "c_") as Partial<CursorPayload>;
    if (
      value.v !== 2 ||
      value.accountId !== accountId ||
      !isNonnegativeInteger(value.time) ||
      typeof value.id !== "string" ||
      !isPositiveLongId(value.id) ||
      !Number.isInteger(value.limit) ||
      value.limit! < 1 ||
      value.limit! > 100 ||
      (value.bookId !== undefined && !isOptionalPositiveLongId(value.bookId)) ||
      (value.startTime !== undefined && !isNonnegativeInteger(value.startTime)) ||
      (value.endTime !== undefined && !isNonnegativeInteger(value.endTime)) ||
      (value.startTime !== undefined && value.endTime !== undefined && value.startTime > value.endTime) ||
      (value.createStartTime !== undefined && !isNonnegativeInteger(value.createStartTime)) ||
      (value.createEndTime !== undefined && !isNonnegativeInteger(value.createEndTime)) ||
      (value.createStartTime !== undefined && value.createEndTime !== undefined && value.createStartTime > value.createEndTime) ||
      (value.type !== undefined && (!Number.isInteger(value.type) || !KNOWN_BILL_TYPES.has(value.type))) ||
      (value.categoryId !== undefined && !isPositiveLongId(value.categoryId)) ||
      (value.tagId !== undefined && (typeof value.tagId !== "string" || value.tagId.length === 0)) ||
      (value.remarkKeyword !== undefined && (
        typeof value.remarkKeyword !== "string" ||
        value.remarkKeyword.trim().length === 0 ||
        value.remarkKeyword.length > MAX_SEARCH_KEYWORD_LENGTH
      )) ||
      (value.assetId !== undefined && (typeof value.assetId !== "string" || !isOptionalPositiveLongId(value.assetId))) ||
      (value.fromAssetId !== undefined && (typeof value.fromAssetId !== "string" || !isOptionalPositiveLongId(value.fromAssetId))) ||
      (value.targetAssetId !== undefined && (typeof value.targetAssetId !== "string" || !isOptionalPositiveLongId(value.targetAssetId)))
    ) {
      throw new Error();
    }
    return value as CursorPayload;
  } catch (error) {
    throw invalidCursor(error);
  }
}

/** 验证可被调用方篡改的高级游标内容，边界与 MCP 输入 schema 一致。 */
function validAdvancedCursorFilters(value: unknown): value is Omit<ListBillsInput, "cursor" | "limit"> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const filters = value as Record<string, unknown>;
  const allowed = new Set([
    "bookId", "allBooks", "startTime", "endTime", "createStartTime", "createEndTime", "type", "types",
    "minMoney", "maxMoney", "categoryId", "categoryIds", "includeSubcategories", "tagId", "tagIds",
    "tagMatch", "remarkKeyword", "assetId", "assetIds", "fromAssetId", "targetAssetId", "source",
    "memberIds", "currency", "noAsset", "noTags", "excludeFromIncomeExpense", "excludeFromBudget", "sort",
  ]);
  if (Object.keys(filters).some((key) => !allowed.has(key))) return false;
  const optional = (key: string, check: (candidate: unknown) => boolean): boolean =>
    filters[key] === undefined || check(filters[key]);
  const list = (key: string, check: (candidate: unknown) => boolean): boolean =>
    optional(key, (candidate) =>
      Array.isArray(candidate) && candidate.length >= 1 && candidate.length <= 100 && candidate.every(check),
    );
  const id = (candidate: unknown): boolean => typeof candidate === "string" && isPositiveLongId(candidate);
  const referenceId = (candidate: unknown): boolean => typeof candidate === "string" && isOptionalPositiveLongId(candidate);
  const time = (candidate: unknown): boolean => isNonnegativeInteger(candidate);
  const money = (candidate: unknown): boolean =>
    typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0 && candidate <= MAX_MONEY;
  const text = (candidate: unknown, max: number): boolean =>
    typeof candidate === "string" && candidate.trim().length > 0 && candidate.length <= max;
  const knownType = (candidate: unknown): boolean =>
    typeof candidate === "number" && Number.isInteger(candidate) && KNOWN_BILL_TYPES.has(candidate);
  const bool = (candidate: unknown): boolean => typeof candidate === "boolean";
  return optional("bookId", referenceId) && optional("allBooks", bool) &&
    optional("startTime", time) && optional("endTime", time) &&
    optional("createStartTime", time) && optional("createEndTime", time) &&
    optional("type", knownType) && list("types", knownType) &&
    optional("minMoney", money) && optional("maxMoney", money) &&
    optional("categoryId", id) && list("categoryIds", id) && optional("includeSubcategories", bool) &&
    optional("tagId", (candidate) => typeof candidate === "string" && candidate.length > 0) &&
    list("tagIds", (candidate) => typeof candidate === "string" && candidate.length > 0) &&
    optional("tagMatch", (candidate) => candidate === "any" || candidate === "all") &&
    optional("remarkKeyword", (candidate) => text(candidate, MAX_SEARCH_KEYWORD_LENGTH)) &&
    optional("assetId", referenceId) && list("assetIds", id) &&
    optional("fromAssetId", referenceId) && optional("targetAssetId", referenceId) &&
    optional("source", (candidate) => [0, 2, 120, 121, 122].includes(Number(candidate)) && typeof candidate === "number") &&
    list("memberIds", (candidate) => typeof candidate === "string" && candidate.length > 0) &&
    optional("currency", (candidate) => typeof candidate === "string" && isCurrencySymbol(candidate)) &&
    optional("noAsset", bool) && optional("noTags", bool) &&
    optional("excludeFromIncomeExpense", bool) && optional("excludeFromBudget", bool) &&
    optional("sort", (candidate) => typeof candidate === "string" && ["timeDesc", "timeAsc", "moneyDesc", "moneyAsc"].includes(candidate));
}

/** 判断请求是否在游标之外又显式提供了筛选或分页参数。 */
export function hasExplicitBillFilters(input: ListBillsInput): boolean {
  return input.bookId !== undefined ||
    input.allBooks !== undefined ||
    input.startTime !== undefined ||
    input.endTime !== undefined ||
    input.createStartTime !== undefined ||
    input.createEndTime !== undefined ||
    input.type !== undefined ||
    input.types !== undefined ||
    input.minMoney !== undefined ||
    input.maxMoney !== undefined ||
    input.categoryId !== undefined ||
    input.categoryIds !== undefined ||
    input.includeSubcategories !== undefined ||
    input.tagId !== undefined ||
    input.tagIds !== undefined ||
    input.tagMatch !== undefined ||
    input.remarkKeyword !== undefined ||
    input.assetId !== undefined ||
    input.assetIds !== undefined ||
    input.fromAssetId !== undefined ||
    input.targetAssetId !== undefined ||
    input.source !== undefined ||
    input.memberIds !== undefined ||
    input.currency !== undefined ||
    input.noAsset !== undefined ||
    input.noTags !== undefined ||
    input.excludeFromIncomeExpense !== undefined ||
    input.excludeFromBudget !== undefined ||
    input.sort !== undefined ||
    input.limit !== undefined;
}

export function usesAdvancedBillFilters(input: ListBillsInput): boolean {
  return input.types !== undefined || input.minMoney !== undefined || input.maxMoney !== undefined ||
    input.categoryIds !== undefined || input.includeSubcategories !== undefined || input.tagIds !== undefined ||
    input.tagMatch !== undefined || input.assetIds !== undefined || input.source !== undefined ||
    input.memberIds !== undefined || input.currency !== undefined || input.noAsset !== undefined ||
    input.noTags !== undefined || input.excludeFromIncomeExpense !== undefined ||
    input.excludeFromBudget !== undefined || input.sort !== undefined;
}

export function normalizeAdvancedBillFilters(
  input: Omit<ListBillsInput, "cursor" | "limit">,
): Omit<ListBillsInput, "cursor" | "limit"> {
  if (input.startTime !== undefined && input.endTime !== undefined && input.startTime > input.endTime) {
    throw new AppError("INVALID_TIME_RANGE", "startTime 不能晚于 endTime");
  }
  if (input.createStartTime !== undefined && input.createEndTime !== undefined && input.createStartTime > input.createEndTime) {
    throw new AppError("INVALID_TIME_RANGE", "createStartTime 不能晚于 createEndTime");
  }
  if (input.minMoney !== undefined && input.maxMoney !== undefined && input.minMoney > input.maxMoney) {
    throw new AppError("INVALID_MONEY_RANGE", "minMoney 不能大于 maxMoney");
  }
  if (input.type !== undefined && input.types !== undefined) {
    throw new AppError("INVALID_FILTER", "type 和 types 不能同时传入");
  }
  if (input.categoryId !== undefined && input.categoryIds !== undefined) {
    throw new AppError("INVALID_FILTER", "categoryId 和 categoryIds 不能同时传入");
  }
  if (input.tagId !== undefined && input.tagIds !== undefined) {
    throw new AppError("INVALID_FILTER", "tagId 和 tagIds 不能同时传入");
  }
  if (input.assetId !== undefined && input.assetIds !== undefined) {
    throw new AppError("INVALID_FILTER", "assetId 和 assetIds 不能同时传入");
  }
  if (
    input.noAsset &&
    (input.assetId !== undefined || input.assetIds !== undefined ||
      input.fromAssetId !== undefined || input.targetAssetId !== undefined)
  ) {
    throw new AppError("INVALID_FILTER", "noAsset 不能与资产 ID 筛选同时使用");
  }
  if (input.noTags && (input.tagId !== undefined || input.tagIds !== undefined)) {
    throw new AppError("INVALID_FILTER", "noTags 不能与标签 ID 筛选同时使用");
  }
  if (input.types?.some((type) => !KNOWN_BILL_TYPES.has(type))) {
    throw new AppError("INVALID_FILTER", "types 包含未知账单类型");
  }
  if (input.currency !== undefined && !isCurrencySymbol(input.currency)) {
    throw new AppError("INVALID_CURRENCY", "currency 不能为空");
  }
  return {
    ...input,
    types: input.types ? [...new Set(input.types)] : undefined,
    categoryIds: input.categoryIds ? [...new Set(input.categoryIds.map(normalizeCategoryId))] : undefined,
    tagIds: input.tagIds ? [...new Set(input.tagIds)] : undefined,
    assetIds: input.assetIds ? [...new Set(input.assetIds.map(normalizeAssetId))] : undefined,
    memberIds: input.memberIds ? [...new Set(input.memberIds)] : undefined,
    currency: input.currency === undefined ? undefined : normalizeCurrencySymbol(input.currency, "筛选币种"),
    remarkKeyword: input.remarkKeyword?.trim(),
    tagMatch: input.tagIds ? input.tagMatch ?? "any" : undefined,
    includeSubcategories: input.categoryIds ? input.includeSubcategories ?? true : undefined,
    sort: input.sort ?? "timeDesc",
  };
}

export function advancedBillMatches(
  raw: Record<string, unknown>,
  row: { type: number; money: number; cateid: string | null; assetid: string },
  filters: Omit<ListBillsInput, "cursor" | "limit">,
  baseCurrency?: string,
): boolean {
  const money = publicMoney(raw, row.money, row.type);
  if (filters.type !== undefined && row.type !== filters.type) return false;
  if (filters.types && !filters.types.includes(row.type)) return false;
  if (filters.minMoney !== undefined && money < filters.minMoney) return false;
  if (filters.maxMoney !== undefined && money > filters.maxMoney) return false;
  if (filters.categoryId !== undefined && row.cateid !== filters.categoryId) return false;
  if (filters.categoryIds && (row.cateid === null || !filters.categoryIds.includes(row.cateid))) return false;
  if (filters.assetId !== undefined && row.assetid !== filters.assetId) return false;
  const assetIds = [String(raw.assetid ?? "-1"), String(raw.fromid ?? "-1"), String(raw.targetid ?? "-1")];
  if (filters.assetIds && !assetIds.some((id) => filters.assetIds!.includes(id))) return false;
  if (filters.noAsset && assetIds.some(isPositiveLongId)) return false;
  const tags = tagIdsFrom(raw);
  if (filters.tagId !== undefined && !tags.includes(filters.tagId)) return false;
  if (filters.tagIds) {
    const matches = filters.tagMatch === "all"
      ? filters.tagIds.every((tag) => tags.includes(tag))
      : filters.tagIds.some((tag) => tags.includes(tag));
    if (!matches) return false;
  }
  if (filters.noTags && tags.length > 0) return false;
  if (filters.source !== undefined && !matchesBillSource(raw, filters.source)) return false;
  if (filters.memberIds && !filters.memberIds.includes(publicUserId(raw.userid))) return false;
  if (filters.currency !== undefined) {
    const conversion = publicCurrencyConversion(raw);
    if ((conversion ? conversion.sourceCurrency : baseCurrency) !== filters.currency) return false;
  }
  const flag = Number(billExtra(raw).flag ?? 0);
  if (filters.excludeFromIncomeExpense !== undefined && ((flag & 1) !== 0) !== filters.excludeFromIncomeExpense) {
    return false;
  }
  if (filters.excludeFromBudget !== undefined && ((flag & 2) !== 0) !== filters.excludeFromBudget) {
    return false;
  }
  return true;
}

/** 与账单列表输出一致的 APP 主金额，用于高级金额筛选和排序。 */
export function billMainMoney(raw: Record<string, unknown>, storedMoney: number, type: number): number {
  return publicMoney(raw, storedMoney, type);
}

function matchesBillSource(raw: Record<string, unknown>, source: number): boolean {
  const platform = Number(raw.platform ?? 0);
  if (source === 120) {
    return platform === 120 || (platform === 1 && Number(raw.importpackid ?? 0) > 1_610_208_000);
  }
  if (source === 2) return platform >= 2 && ![120, 121, 122].includes(platform);
  return platform === source;
}

/** 判断值是否为非负整数。 */
export function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}
