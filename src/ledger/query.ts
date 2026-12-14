import { decimalAdd, decimalSubtract } from "../core/decimal.ts";
import { AppError } from "../core/errors.ts";
import { normalizeBillId, normalizeBookId } from "../core/ids.ts";
import type { QianjiClient } from "../core/protocol.ts";
import { parseDayBoundary } from "../core/time.ts";
import { billFingerprint, cachedRawBill, toPublicBill, type PublicBill } from "./mapper.ts";
import type { LedgerStore } from "./store.ts";
import { LedgerSync, type ContextOptions, type EngineOptions } from "./sync.ts";

export interface QueryBillsFilter {
  bookId?: string;
  startDate?: string;
  endDate?: string;
  startTime?: number;
  endTime?: number;
  types?: number[];
  categoryId?: string;
  assetId?: string;
  remarkKeyword?: string;
  tagIds?: string[];
  minMoney?: number;
  maxMoney?: number;
  sort?: "timeDesc" | "timeAsc" | "moneyDesc" | "moneyAsc";
  limit?: number;
  offset?: number;
  refresh?: boolean;
}

/** 从持有的本地快照筛选，调用方负责先同步。 */
export function selectBills(store: LedgerStore, filter: Omit<QueryBillsFilter, "offset" | "limit">) {
  const startTime = filter.startTime ?? (filter.startDate ? parseDayBoundary(filter.startDate, false) : undefined);
  const endTime = filter.endTime ?? (filter.endDate ? parseDayBoundary(filter.endDate, true) : undefined);
  const bookId = filter.bookId ? normalizeBookId(filter.bookId) : undefined;
  const keyword = filter.remarkKeyword?.trim().toLowerCase();
  if (startTime !== undefined && endTime !== undefined && startTime > endTime) {
    throw new AppError("INVALID_DATE", "起始时间晚于结束时间");
  }

  const matched: PublicBill[] = [];
  for (const row of store.listBills(bookId, startTime, endTime)) {
    if (filter.types?.length && !filter.types.includes(row.type)) continue;
    if (filter.categoryId && row.cateid !== filter.categoryId) continue;
    if (filter.assetId && row.assetid !== filter.assetId && row.fromid !== filter.assetId && row.targetid !== filter.assetId) continue;
    if (keyword && !row.remark.toLowerCase().includes(keyword)) continue;
    const bill = toPublicBill(cachedRawBill(row));
    if (filter.tagIds?.length && !filter.tagIds.some((id) => bill.tagIds.includes(id))) continue;
    if (filter.minMoney !== undefined && bill.money < filter.minMoney) continue;
    if (filter.maxMoney !== undefined && bill.money > filter.maxMoney) continue;
    matched.push(bill);
  }

  return matched;
}

/** 同步后查询及附件直读，不包含变更账目操作。 */
export class LedgerReader {
  protected readonly syncer: LedgerSync;
  readonly store: LedgerStore;
  readonly client: QianjiClient;

  constructor(options: EngineOptions) {
    this.syncer = new LedgerSync(options);
    this.store = this.syncer.store;
    this.client = this.syncer.client;
  }

  sync(options: { full?: boolean; refreshCatalogs?: boolean } = {}) {
    return this.syncer.sync(options);
  }

  getContext(options: ContextOptions = {}) {
    return this.syncer.getContext(options);
  }

  /** 一次读取完整筛选范围，预对账不受交互查询的分页上限影响。 */
  async matchingBills(filter: Omit<QueryBillsFilter, "offset" | "limit">) {
    await this.syncer.ensureSynced(filter.refresh === true);
    return selectBills(this.store, filter);
  }

  async queryBills(filter: QueryBillsFilter = {}) {
    const matched = await this.matchingBills(filter);
    const limit = Math.min(Math.max(filter.limit ?? 500, 1), 2000);
    const offset = Math.max(filter.offset ?? 0, 0);
    const sort = filter.sort ?? "timeDesc";
    matched.sort((a, b) => {
      if (sort === "timeAsc") return a.time - b.time || a.id.localeCompare(b.id);
      if (sort === "moneyDesc") return b.money - a.money || b.time - a.time;
      if (sort === "moneyAsc") return a.money - b.money || a.time - b.time;
      return b.time - a.time || b.id.localeCompare(a.id);
    });

    let totalExpense = 0;
    let totalIncome = 0;
    for (const bill of matched) {
      if (bill.excludeFromIncomeExpense) continue;
      if (bill.type === 0 || bill.type === 5) {
        totalExpense = decimalAdd(totalExpense, decimalSubtract(bill.money, bill.discount ?? 0));
      } else if (bill.type === 1) {
        totalIncome = decimalAdd(totalIncome, bill.money);
      } else if (bill.type === 20) {
        totalExpense = decimalSubtract(totalExpense, bill.money);
      }
    }

    const page = matched.slice(offset, offset + limit);
    return {
      totalCount: matched.length,
      returnedCount: page.length,
      hasMore: offset + page.length < matched.length,
      summary: {
        expense: totalExpense,
        income: totalIncome,
        net: decimalSubtract(totalIncome, totalExpense),
      },
      bills: page,
    };
  }

  /** 读取单笔或多笔账单详情、防覆盖指纹，以及可选的附件原图直读。 */
  async getBills(billIds: string[], options: { refresh?: boolean } = {}) {
    if (billIds.length === 0 || billIds.length > 100) {
      throw new AppError("INVALID_BILL_IDS", "billIds 数量必须为 1 至 100");
    }
    const ids = billIds.map(normalizeBillId);
    await this.syncer.ensureSynced(options.refresh === true);
    return {
      results: ids.map((billId) => {
        const row = this.store.getBill(billId);
        if (!row) return { billId, bill: null, fingerprint: null };
        const bill = toPublicBill(cachedRawBill(row));
        return { billId, bill, fingerprint: billFingerprint(bill) };
      }),
    };
  }

  async getBill(billId: string, options: { refresh?: boolean; imageIndex?: number } = {}) {
    const id = normalizeBillId(billId);
    await this.syncer.ensureSynced(options.refresh === true);
    const row = this.store.getBill(id);
    if (!row) throw new AppError("BILL_NOT_FOUND", `账单 ${id} 不存在`);
    const bill = toPublicBill(cachedRawBill(row));
    let image: { index: number; mimeType: string; data: string } | undefined;
    if (options.imageIndex !== undefined) {
      if (!Number.isInteger(options.imageIndex) || options.imageIndex < 1 || options.imageIndex > bill.imageUrls.length) {
        throw new AppError("IMAGE_INDEX_OUT_OF_RANGE", `附件序号无效，当前共有 ${bill.imageUrls.length} 张图片`);
      }
      const downloaded = await this.client.readBillImage(bill.imageUrls[options.imageIndex - 1]!);
      image = { index: options.imageIndex, ...downloaded };
    }
    return { bill, fingerprint: billFingerprint(bill), ...(image ? { image } : {}) };
  }
}
