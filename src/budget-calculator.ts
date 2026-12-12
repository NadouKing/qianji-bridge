import { calculateBudgetBillAmounts } from "./bill-statistics.ts";
import type { BillRow } from "./data-store.ts";
import { decimalAdd, decimalSubtract } from "./decimal.ts";
import { AppError } from "./errors.ts";
import { isPositiveLongId } from "./ids.ts";
import type { BudgetPeriod } from "./qianji-client.ts";
import { cachedBillObject, categoryChildren } from "./qianji-mappers.ts";
import {
  calendarDays,
  localDate,
  localSecond,
  localTime,
  nextDay,
  offsetSeconds,
  startOfDay,
  timeZone,
} from "./time.ts";

export type ResolvedBudgetPeriod = {
  filter: BudgetPeriod;
  startTime: number;
  endTime: number;
};

interface BudgetCategoryDefinition {
  id: string;
  name: string;
  parentId?: string;
  limit: number;
}

interface BudgetCategoryUsage {
  used: number;
  count: number;
}

export function budgetBookRange(book: Record<string, unknown> | undefined): string | undefined {
  if (!book || book.config === undefined || book.config === null) return undefined;
  if (typeof book.config !== "object" || Array.isArray(book.config)) {
    throw new AppError("QIANJI_RESPONSE_INVALID", "钱迹账本月份范围配置无效", 502);
  }
  const range = (book.config as Record<string, unknown>).range;
  if (range === undefined || range === null || range === "") return undefined;
  if (typeof range !== "string") {
    throw new AppError("QIANJI_RESPONSE_INVALID", "钱迹账本月份范围配置无效", 502);
  }
  return range;
}

export function resolveBudgetPeriod(
  input: BudgetPeriod | undefined,
  range: string | undefined,
  nowMs: number,
): ResolvedBudgetPeriod {
  const startDay = budgetStartDay(range);
  let filter = input;
  if (!filter) {
    const local = localTime(nowMs / 1000);
    let year = local.year;
    let month = local.month;
    if (Math.floor(nowMs / 1000) < localSecond(year, month, startDay)) {
      const previous = new Date(Date.UTC(year, month - 2, 1));
      year = previous.getUTCFullYear();
      month = previous.getUTCMonth() + 1;
    }
    filter = { kind: "month", year, month };
  }
  if (!Number.isInteger(filter.year) || filter.year < 1970 || filter.year > 9999) {
    throw new AppError("INVALID_BUDGET_PERIOD", "预算年份必须是 1970 到 9999 之间的整数");
  }
  if (filter.kind === "month") {
    if (!Number.isInteger(filter.month) || filter.month < 1 || filter.month > 12) {
      throw new AppError("INVALID_BUDGET_PERIOD", "预算月份必须是 1 到 12 之间的整数");
    }
    const startTime = localSecond(filter.year, filter.month, startDay);
    return {
      filter,
      startTime,
      endTime: localSecond(filter.year, filter.month + 1, startDay) - 1,
    };
  }
  if (filter.kind !== "year") {
    throw new AppError("INVALID_BUDGET_PERIOD", "预算期间只支持月份或年份");
  }
  return {
    filter,
    startTime: localSecond(filter.year, 1, 1),
    endTime: localSecond(filter.year + 1, 1, 1) - 1,
  };
}

function budgetStartDay(range: string | undefined): number {
  if (!range?.startsWith("m")) return 1;
  const day = Number(range.slice(1));
  if (!Number.isSafeInteger(day) || day < 1) {
    throw new AppError("QIANJI_RESPONSE_INVALID", "钱迹账本月份起始日无效", 502);
  }
  return day;
}

export function calculateBudget(options: {
  budgets: Record<string, unknown>[];
  categories: Record<string, unknown>[];
  rows: BillRow[];
  allRows: BillRow[];
  period: ResolvedBudgetPeriod;
  currency: string;
  includeDailyStatistics: boolean;
  nowMs: number;
}): Record<string, unknown> {
  const categoryIndex = new Map<string, { name: string; parentId?: string }>();
  for (const category of options.categories) indexBudgetCategory(categoryIndex, category);
  for (const budget of options.budgets) {
    if (budget.category && typeof budget.category === "object" && !Array.isArray(budget.category)) {
      indexBudgetCategory(categoryIndex, budget.category as Record<string, unknown>);
    }
  }

  let fullLimit = 0;
  const definitions = new Map<string, BudgetCategoryDefinition>();
  const order: string[] = [];
  for (const budget of options.budgets) {
    const flag = Number(budget.flag);
    if (flag !== 1 && flag !== 2) continue;
    const limit = budgetResponseAmount(budget.money);
    if (flag === 1) {
      fullLimit = limit;
      continue;
    }
    const id = String(budget.cateid ?? "");
    const category = categoryIndex.get(id);
    if (!isPositiveLongId(id) || !category) continue;
    if (!definitions.has(id)) order.push(id);
    if (limit > 0) definitions.set(id, { id, ...category, limit });
    else definitions.delete(id);
  }

  const parentIds = new Set([...definitions.values()].filter(({ parentId }) => !parentId).map(({ id }) => id));
  const childrenByParent = new Map<string, BudgetCategoryDefinition[]>();
  for (const id of order) {
    const definition = definitions.get(id);
    if (!definition?.parentId || !parentIds.has(definition.parentId)) continue;
    const children = childrenByParent.get(definition.parentId) ?? [];
    children.push(definition);
    childrenByParent.set(definition.parentId, children);
  }
  const rootDefinitions = order
    .map((id) => definitions.get(id))
    .filter((definition): definition is BudgetCategoryDefinition =>
      Boolean(definition && (!definition.parentId || !parentIds.has(definition.parentId))),
    );
  const effectiveLimit = (definition: BudgetCategoryDefinition): number => Math.max(
    definition.limit,
    (childrenByParent.get(definition.id) ?? []).reduce((total, child) => decimalAdd(total, child.limit), 0),
  );
  const totalCategoryLimit = rootDefinitions.reduce((total, definition) =>
    decimalAdd(total, effectiveLimit(definition)), 0,
  );
  const configured = fullLimit > 0 || totalCategoryLimit > 0;
  const period = {
    ...options.period.filter,
    startTime: options.period.startTime,
    endTime: options.period.endTime,
    timeZone: timeZone(),
    timezoneOffsetSeconds: offsetSeconds(options.period.startTime),
  };
  if (!configured) {
    return {
      period,
      currency: options.currency,
      configured: false,
      summary: null,
      categories: [],
      ...(options.includeDailyStatistics ? { dailyStatistics: [] } : {}),
    };
  }

  const spendingScope = fullLimit > totalCategoryLimit ? "allExpenses" : "budgetedCategories";
  const budgetedCategoryIds = new Set(definitions.keys());
  const usage = new Map<string, BudgetCategoryUsage>();
  const dailySpend = new Map<number, number>();
  const rawById = new Map(options.allRows.map((row) => [row.id, cachedBillObject(row)]));
  let allSpend = 0;
  let excludedFromBudget = 0;
  for (const row of options.rows) {
    if (![0, 2, 3, 5, 10].includes(row.type)) continue;
    const raw = rawById.get(row.id)!;
    const amounts = calculateBudgetBillAmounts(raw, options.currency, rawById);
    if (amounts.spend > 0) allSpend = decimalAdd(allSpend, amounts.spend);
    let categoryRoot: string | undefined;
    if ([0, 5, 10].includes(row.type)) {
      if (amounts.excludedFromBudget > 0) {
        excludedFromBudget = decimalAdd(excludedFromBudget, amounts.excludedFromBudget);
      }
      if (row.cateid) {
        const category = categoryIndex.get(row.cateid);
        categoryRoot = category?.parentId ?? row.cateid;
        addBudgetCategoryUsage(usage, categoryRoot, amounts.spend);
        if (category?.parentId) addBudgetCategoryUsage(usage, row.cateid, amounts.spend);
      }
    }
    const included = spendingScope === "allExpenses"
      || (row.cateid !== null && budgetedCategoryIds.has(row.cateid))
      || (categoryRoot !== undefined && budgetedCategoryIds.has(categoryRoot));
    if (included && amounts.spend > 0) {
      const day = startOfDay(row.time);
      dailySpend.set(day, decimalAdd(dailySpend.get(day) ?? 0, amounts.spend));
    }
  }

  const categories = rootDefinitions.map((definition) => publicBudgetCategory(
    definition,
    effectiveLimit(definition),
    usage,
    (childrenByParent.get(definition.id) ?? []).map((child) => publicBudgetCategory(child, child.limit, usage, [])),
  ));
  const categorySpend = rootDefinitions.reduce((total, definition) =>
    decimalAdd(total, usage.get(definition.id)?.used ?? 0), 0,
  );
  const limit = Math.max(fullLimit, totalCategoryLimit);
  const used = spendingScope === "allExpenses" ? allSpend : categorySpend;
  const remaining = decimalSubtract(limit, used);
  const totalDays = calendarDays(options.period.startTime, options.period.endTime + 1);
  const now = Math.floor(options.nowMs / 1000);
  const remainingDays = options.period.filter.kind === "month"
      && now >= options.period.startTime && now <= options.period.endTime
    ? calendarDays(startOfDay(now), options.period.endTime + 1)
    : 0;
  const summary: Record<string, unknown> = {
    spendingScope,
    limit,
    used,
    remaining,
    excludedFromBudgetAmount: excludedFromBudget,
    dailyAverageBudget: limit / totalDays,
  };
  if (remainingDays > 0 && limit > 0 && remaining >= 0) {
    summary.remainingDailyAverage = remaining / remainingDays;
  }
  return {
    period,
    currency: options.currency,
    configured: true,
    summary,
    categories,
    ...(options.includeDailyStatistics
      ? { dailyStatistics: publicBudgetDays(options.period, limit, dailySpend) }
      : {}),
  };
}

function indexBudgetCategory(
  index: Map<string, { name: string; parentId?: string }>,
  category: Record<string, unknown>,
): void {
  const id = String(category.id ?? category.cateid ?? "");
  if (!isPositiveLongId(id)) return;
  const parentId = String(category.parentid ?? "-1");
  index.set(id, {
    name: String(category.name ?? ""),
    ...(isPositiveLongId(parentId) ? { parentId } : {}),
  });
  for (const child of categoryChildren(category)) indexBudgetCategory(index, child);
}

function budgetResponseAmount(value: unknown): number {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) {
    throw new AppError("QIANJI_RESPONSE_INVALID", "钱迹预算金额无效", 502);
  }
  return amount;
}

function addBudgetCategoryUsage(
  usage: Map<string, BudgetCategoryUsage>,
  categoryId: string,
  spend: number,
): void {
  const current = usage.get(categoryId) ?? { used: 0, count: 0 };
  if (spend > 0) current.used = decimalAdd(current.used, spend);
  current.count++;
  usage.set(categoryId, current);
}

function publicBudgetCategory(
  definition: BudgetCategoryDefinition,
  limit: number,
  usage: Map<string, BudgetCategoryUsage>,
  children: Record<string, unknown>[],
): Record<string, unknown> {
  const current = usage.get(definition.id) ?? { used: 0, count: 0 };
  return {
    categoryId: definition.id,
    name: definition.name,
    limit,
    used: current.used,
    remaining: decimalSubtract(limit, current.used),
    billCount: current.count,
    children,
  };
}

function publicBudgetDays(
  period: ResolvedBudgetPeriod,
  limit: number,
  spending: Map<number, number>,
): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = [];
  let cumulativeSpend = 0;
  for (let time = period.startTime; time <= period.endTime; time = nextDay(time)) {
    const spend = spending.get(time) ?? 0;
    cumulativeSpend = decimalAdd(cumulativeSpend, spend);
    result.push({
      date: localDate(time),
      spend,
      cumulativeSpend,
      remaining: decimalSubtract(limit, cumulativeSpend),
    });
  }
  return result;
}
