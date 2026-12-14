import { randomUUID } from "node:crypto";
import { decodeImageBase64, imageIdentity } from "../core/attachments.ts";
import { decimalAdd, decimalSubtract, requireMoney } from "../core/decimal.ts";
import { AppError, toErrorPayload } from "../core/errors.ts";
import { fingerprint } from "../core/fingerprint.ts";
import {
  createBillId,
  isPositiveLongId,
  normalizeAssetId,
  normalizeBillId,
  normalizeBookId,
  normalizeCategoryId,
  normalizeTagId,
} from "../core/ids.ts";
import { QianjiClient, type PullPage, type SessionAuth, type SyncBillResult } from "../core/protocol.ts";
import { parseDayBoundary } from "../core/time.ts";
import {
  billAdjustment,
  billExtra,
  billFingerprint,
  cachedRawBill,
  DISPLAY_FIELDS,
  inputBillMoney,
  refundRelationshipMap,
  reimbursementRelationshipMap,
  relationshipTotal,
  resolveBillFlag,
  storedBillMoney,
  tagIdsFrom,
  toPublicAsset,
  toPublicBill,
  toPublicBook,
  toPublicCategory,
  toPublicRepeatTask,
  toPublicTag,
  type PublicBill,
} from "./mapper.ts";
import { LedgerStore } from "./store.ts";

const GLOBAL_BOOK_ID = "-1";
const MAX_SYNC_PAGES = 200;
const CATALOG_TTL_SECONDS = 3600;
const isReimbursementBillType = (type: number) => type === 15 || type === 21;

export interface Credentials {
  account: string;
  password: string;
}

export interface EngineOptions {
  store: LedgerStore;
  client?: QianjiClient;
  credentials?: () => Credentials | null;
  now?: () => number;
}

export interface ExpectedBill {
  billId: string;
  hash: string;
}

export interface WriteOptions {
  requestId?: string;
  expectedBills?: ExpectedBill[];
}

export interface CreateBillInput {
  bookId?: string;
  time?: number;
  type: 0 | 1;
  money: number;
  discount?: number;
  categoryId: string;
  assetId?: string | null;
  remark?: string;
  tagIds?: string[];
  reimbursable?: boolean;
  excludeFromIncomeExpense?: boolean;
  excludeFromBudget?: boolean;
}

export interface UpdateBillPatch {
  bookId?: string;
  time?: number;
  money?: number;
  discount?: number;
  categoryId?: string;
  assetId?: string | null;
  remark?: string;
  tagIds?: string[];
  reimbursable?: boolean;
  excludeFromIncomeExpense?: boolean;
  excludeFromBudget?: boolean;
}

export interface CreateTransferInput {
  bookId?: string;
  time?: number;
  money: number;
  fromAssetId: string;
  targetAssetId: string;
  creditRepayment?: boolean;
  fee?: number;
  discount?: number;
  remark?: string;
  tagIds?: string[];
  excludeFromIncomeExpense?: boolean;
  excludeFromBudget?: boolean;
}

export interface UpdateTransferPatch {
  bookId?: string;
  time?: number;
  money?: number;
  fromAssetId?: string;
  targetAssetId?: string;
  creditRepayment?: boolean;
  fee?: number;
  discount?: number;
  remark?: string;
  tagIds?: string[];
  excludeFromIncomeExpense?: boolean;
  excludeFromBudget?: boolean;
}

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

/** 精简单用户账务引擎：自动登录/同步、写前指纹校验、幂等回执与写后回读核验。 */
export class LedgerEngine {
  readonly store: LedgerStore;
  readonly client: QianjiClient;
  private readonly getCredentials: () => Credentials | null;
  private readonly now: () => number;

  constructor(options: EngineOptions) {
    this.store = options.store;
    this.client = options.client ?? new QianjiClient({ now: options.now });
    this.getCredentials = options.credentials ?? defaultEnvCredentials;
    this.now = options.now ?? Date.now;
  }

  /** 增量或全量同步账单，并按需刷新目录。 */
  async sync(options: { full?: boolean; refreshCatalogs?: boolean } = {}): Promise<{
    syncedAt: number;
    totalBills: number;
    changesApplied: number;
    deletesApplied: number;
  }> {
    return this.store.exclusive(() => this.withSession(async (session) => {
      const result = await this.pullBills(session, options.full === true);
      if (options.refreshCatalogs !== false) {
        this.store.invalidateCatalog();
      }
      return result;
    }));
  }

  /** 一次读取账本、资产、分类、标签与周期任务目录。 */
  async getContext(options: {
    bookId?: string;
    includeBalances?: boolean;
    includeHidden?: boolean;
    refresh?: boolean;
  } = {}) {
    return this.withSession(async (session) => {
      const force = options.refresh === true;
      const includeHidden = options.includeHidden ?? false;
      const includeBalances = options.includeBalances ?? false;
      const [booksRaw, assetsRaw, tagsRaw, repeatRaw] = await Promise.all([
        this.loadCatalog("books", "", force, () => this.client.listBooks(session, true)),
        this.loadCatalog("assets", "", force, () => this.client.listAssets(session, true)),
        this.loadCatalog("tags", "", force, () => this.client.listTags(session, -1)),
        this.loadCatalog("repeat_tasks", "", force, () => this.client.listRepeatTasks(session)),
      ]);
      const books = booksRaw
        .map(toPublicBook)
        .filter((b) => includeHidden || b.visible);
      const targetBookId = options.bookId ? normalizeBookId(options.bookId) : (books[0]?.bookId ?? GLOBAL_BOOK_ID);
      const categoriesRaw = await this.loadCatalog(
        "categories",
        targetBookId,
        force,
        () => this.client.listCategories(session, targetBookId, -1),
      );
      const assets = assetsRaw
        .filter((a) => includeHidden || Number(a.status ?? 0) === 0)
        .map((a) => toPublicAsset(a, includeBalances));
      const tags = tagsRaw
        .map(toPublicTag)
        .filter((t) => includeHidden || t.status === 1);
      const syncState = this.store.getSyncState();
      return {
        uid: session.uid,
        syncedAt: syncState?.syncedAt ?? null,
        totalCachedBills: this.store.countBills(),
        books,
        activeBookId: targetBookId,
        assets,
        categories: categoriesRaw.map(toPublicCategory),
        tags,
        repeatTasks: repeatRaw.map(toPublicRepeatTask),
      };
    });
  }

  /** 一次读取完整筛选范围，预对账不受交互查询的分页上限影响。 */
  async matchingBills(filter: Omit<QueryBillsFilter, "offset" | "limit">) {
    await this.ensureSynced(filter.refresh === true);
    const startTime = filter.startTime ?? (filter.startDate ? parseDayBoundary(filter.startDate, false) : undefined);
    const endTime = filter.endTime ?? (filter.endDate ? parseDayBoundary(filter.endDate, true) : undefined);
    const bookId = filter.bookId ? normalizeBookId(filter.bookId) : undefined;
    const keyword = filter.remarkKeyword?.trim().toLowerCase();
    if (startTime !== undefined && endTime !== undefined && startTime > endTime) {
      throw new AppError("INVALID_DATE", "起始时间晚于结束时间");
    }

    const matched: PublicBill[] = [];
    for (const row of this.store.listBills(bookId, startTime, endTime)) {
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
    await this.ensureSynced(options.refresh === true);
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
    await this.ensureSynced(options.refresh === true);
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

  getOperationStatus(requestId: string) {
    const receipt = this.store.getReceipt(requestId);
    if (!receipt) return { requestId, state: "notFound" as const };
    return {
      requestId: receipt.requestId,
      tool: receipt.tool,
      state: receipt.state,
      updatedAt: receipt.updatedAt,
      result: receipt.resultJson ? JSON.parse(receipt.resultJson) : null,
      error: receipt.errorJson ? JSON.parse(receipt.errorJson) : null,
    };
  }

  /** 创建一笔或多笔普通收支（含待报销支出），写后自动同步回读核验。 */
  async createBills(inputs: CreateBillInput[], opts: WriteOptions = {}) {
    if (inputs.length === 0) throw new AppError("INVALID_BILLS", "bills 不能为空");
    return this.runWrite(opts.requestId, "create_bills", { bills: inputs }, opts.expectedBills, async (session) => {
      const nowSec = Math.floor(this.now() / 1000);
      const usedIds = new Set<string>();
      const payloads: Record<string, unknown>[] = [];
      for (const item of inputs) {
        const bookId = normalizeBookId(item.bookId ?? GLOBAL_BOOK_ID);
        const categoryId = normalizeCategoryId(item.categoryId);
        const assetId = normalizeAssetId(item.assetId, false);
        const tagIds = (item.tagIds ?? []).map(normalizeTagId);
        if (item.type === 1 && item.reimbursable) throw new AppError("INVALID_REIMBURSABLE", "收入不能标记为待报销");
        if (item.type === 1 && (item.discount ?? 0) > 0) throw new AppError("BILL_ADJUSTMENT_UNSUPPORTED", "收入不支持优惠金额");
        const adjustment = billAdjustment(item.money, 0, item.discount ?? 0);
        const money = storedBillMoney(item.money, adjustment);
        const flag = resolveBillFlag(0, item);
        let id: string;
        do id = createBillId(this.now()); while (usedIds.has(id));
        usedIds.add(id);
        const extra: Record<string, unknown> = { flag, tags: tagIds, transfee: adjustment };
        const hasExtra = flag !== 0 || tagIds.length > 0 || adjustment !== 0;
        payloads.push({
          id,
          userid: session.uid,
          bookid: bookId,
          time: item.time ?? nowSec,
          type: item.type === 0 && item.reimbursable ? 5 : item.type,
          money,
          remark: item.remark ?? "",
          status: 2,
          cateid: categoryId,
          assetid: assetId,
          fromid: "-1",
          targetid: "-1",
          createtime: nowSec,
          updatetime: nowSec,
          platform: 0,
          images: [],
          ...(hasExtra ? { extra } : {}),
        });
      }
      return { bills: await this.syncChanges(session, payloads, "create") };
    });
  }

  /** 修改一笔或多笔普通收支（支持局部补丁，保留原附件与未修改字段）。 */
  async updateBills(updates: Array<{ billId: string; patch: UpdateBillPatch }>, opts: WriteOptions = {}) {
    if (updates.length === 0) throw new AppError("INVALID_UPDATES", "updates 不能为空");
    const ids = updates.map((u) => normalizeBillId(u.billId));
    if (new Set(ids).size !== ids.length) throw new AppError("INVALID_UPDATES", "updates 存在重复 billId");
    return this.runWrite(opts.requestId, "update_bills", { updates }, opts.expectedBills, async (session) => {
      const prepared: Record<string, unknown>[] = [];
      for (const { billId, patch } of updates) {
        const id = normalizeBillId(billId);
        const row = this.store.getBill(id);
        if (!row) throw new AppError("BILL_NOT_FOUND", `账单 ${id} 不存在`);
        const raw = cachedRawBill(row);
        const currentType = Number(raw.type);
        if (![0, 1, 5].includes(currentType)) {
          throw new AppError("BILL_SCENARIO_MISMATCH", "update_bills 仅支持普通收支或待报销支出");
        }
        const semanticType = currentType === 1 ? 1 : 0;
        if (semanticType === 1 && patch.reimbursable) throw new AppError("INVALID_REIMBURSABLE", "收入不能标记为待报销");
        if (semanticType === 1 && (patch.discount ?? 0) > 0) throw new AppError("BILL_ADJUSTMENT_UNSUPPORTED", "收入不支持优惠");
        const currentAdj = Number(billExtra(raw).transfee ?? 0);
        const currentInputMoney = inputBillMoney(raw.money, currentAdj);
        const nextInputMoney = patch.money ?? currentInputMoney;
        if (patch.money !== undefined || patch.discount !== undefined) {
          const nextAdj = billAdjustment(nextInputMoney, 0, patch.discount ?? Math.max(-currentAdj, 0));
          raw.money = storedBillMoney(nextInputMoney, nextAdj);
          const extra = { ...billExtra(raw), transfee: nextAdj };
          raw.extra = extra;
        }
        if (patch.bookId !== undefined) raw.bookid = normalizeBookId(patch.bookId);
        if (patch.time !== undefined) raw.time = patch.time;
        if (patch.categoryId !== undefined) raw.cateid = normalizeCategoryId(patch.categoryId);
        if (patch.assetId !== undefined) raw.assetid = normalizeAssetId(patch.assetId, false);
        if (patch.remark !== undefined) raw.remark = patch.remark;
        if (semanticType === 0 && patch.reimbursable !== undefined) raw.type = patch.reimbursable ? 5 : 0;
        if (patch.tagIds !== undefined || patch.excludeFromIncomeExpense !== undefined || patch.excludeFromBudget !== undefined) {
          const extra = { ...billExtra(raw) };
          if (patch.tagIds !== undefined) extra.tags = patch.tagIds.map(normalizeTagId);
          if (patch.excludeFromIncomeExpense !== undefined || patch.excludeFromBudget !== undefined) {
            extra.flag = resolveBillFlag(extra.flag, patch);
          }
          raw.extra = extra;
        }
        raw.userid = session.uid;
        raw.updatetime = Math.floor(this.now() / 1000);
        raw.status = 2;
        for (const field of DISPLAY_FIELDS) delete raw[field];
        prepared.push(raw);
      }
      return { bills: await this.syncChanges(session, prepared, "update") };
    });
  }

  /** 删除一笔或多笔账单，有关联退款/报销时需显式指定 `cascadeRelatedBills`。 */
  async deleteBills(deletions: Array<{ billId: string; cascadeRelatedBills?: boolean }>, opts: WriteOptions = {}) {
    if (deletions.length === 0) throw new AppError("INVALID_DELETIONS", "deletions 不能为空");
    return this.runWrite(opts.requestId, "delete_bills", { deletions }, opts.expectedBills, async (session) => {
      const allIds: string[] = [];
      for (const item of deletions) {
        const id = normalizeBillId(item.billId);
        const row = this.store.getBill(id);
        if (!row) throw new AppError("BILL_NOT_FOUND", `账单 ${id} 不存在`);
        const raw = cachedRawBill(row);
        const related = [
          ...refundRelationshipMap(raw).keys(),
          ...reimbursementRelationshipMap(raw).keys(),
        ];
        if (related.length > 0 && !item.cascadeRelatedBills) {
          throw new AppError("BILL_HAS_RELATED_RECORDS", `账单 ${id} 存在 ${related.length} 条关联退款或报销，需确认 cascadeRelatedBills=true`);
        }
        allIds.push(...related, id);
      }
      const uniqueIds = [...new Set(allIds)];
      const guarded = new Set(opts.expectedBills?.map((item) => item.billId));
      if (uniqueIds.some((id) => !guarded.has(id))) {
        throw new AppError("INVALID_FINGERPRINT", "删除前需核对全部目标账单及级联记录的最新指纹");
      }
      await this.deleteAndVerify(session, uniqueIds);
      return { deletedIds: uniqueIds };
    });
  }

  private async deleteAndVerify(session: SessionAuth, ids: string[]) {
    const deleted = new Set(ids);
    const parents = new Set<string>();
    for (const id of ids) {
      const row = this.store.getBill(id);
      if (!row || (row.type !== 20 && !isReimbursementBillType(row.type))) continue;
      const extra = billExtra(cachedRawBill(row));
      const source = String(row.type === 20 ? extra.refundsid : extra.bxsid);
      if (isPositiveLongId(source) && !deleted.has(source)) parents.add(source);
    }
    const result = await this.client.syncBills(session, { bills: { dellist: ids } });
    assertSyncSucceeded(result, ids, "delete");
    await this.readBack(session);
    for (const id of deleted) {
      if (this.store.getBill(id)) throw new AppError("WRITE_CONFIRMATION_FAILED", `删除后回读仍存在账单 ${id}`);
    }
    for (const id of parents) {
      const row = this.store.getBill(id);
      if (!row) throw new AppError("WRITE_CONFIRMATION_FAILED", "删除后源账单缺失");
      const raw = cachedRawBill(row);
      if ([...refundRelationshipMap(raw).keys(), ...reimbursementRelationshipMap(raw).keys()].some(key => deleted.has(key))) {
        throw new AppError("WRITE_CONFIRMATION_FAILED", "删除后仍存在退款或报销关联");
      }
    }
  }

  /** 创建转账或信用卡还款（支持手续费 fee 或立减 discount，二选一）。 */
  async createTransfer(input: CreateTransferInput, opts: WriteOptions = {}) {
    return this.runWrite(opts.requestId, "create_transfer", input as unknown as Record<string, unknown>, opts.expectedBills, async (session) => {
      const bookId = normalizeBookId(input.bookId ?? GLOBAL_BOOK_ID);
      const fromAssetId = normalizeAssetId(input.fromAssetId, true);
      const targetAssetId = normalizeAssetId(input.targetAssetId, true);
      if (fromAssetId === targetAssetId) throw new AppError("INVALID_TRANSFER_ASSETS", "转出与转入资产不能相同");
      const adjustment = billAdjustment(input.money, input.fee ?? 0, input.discount ?? 0);
      const money = storedBillMoney(input.money, adjustment);
      const flag = resolveBillFlag(0, input);
      const tagIds = (input.tagIds ?? []).map(normalizeTagId);
      const assets = await this.loadCatalog("assets", "", false, () => this.client.listAssets(session, true));
      const from = assets.find((a) => String(a.id) === fromAssetId);
      const target = assets.find((a) => String(a.id) === targetAssetId);
      if (!from || !target) throw new AppError("ASSET_NOT_FOUND", "转出或转入资产不存在");
      const nowSec = Math.floor(this.now() / 1000);
      const id = createBillId(this.now());
      const extra: Record<string, unknown> = { transfee: adjustment };
      if (tagIds.length > 0) extra.tags = tagIds;
      if (flag !== 0) extra.flag = flag;
      const raw: Record<string, unknown> = {
        id,
        userid: session.uid,
        bookid: bookId,
        time: input.time ?? nowSec,
        type: input.creditRepayment ? 3 : 2,
        money,
        remark: input.remark ?? "",
        status: 2,
        cateid: "-1",
        assetid: "-1",
        fromid: fromAssetId,
        targetid: targetAssetId,
        fromact: String(from.name ?? ""),
        targetact: String(target.name ?? ""),
        descinfo: `${String(from.name ?? "")}->${String(target.name ?? "")}`,
        createtime: nowSec,
        updatetime: nowSec,
        platform: 0,
        images: [],
        extra,
      };
      const bills = await this.syncChanges(session, [raw], "create");
      return { bill: bills[0]! };
    });
  }

  /** 修改转账或信用卡还款。 */
  async updateTransfer(billId: string, patch: UpdateTransferPatch, opts: WriteOptions = {}) {
    const id = normalizeBillId(billId);
    return this.runWrite(opts.requestId, "update_transfer", { billId: id, patch }, opts.expectedBills, async (session) => {
      const row = this.store.getBill(id);
      if (!row) throw new AppError("BILL_NOT_FOUND", `账单 ${id} 不存在`);
      const raw = cachedRawBill(row);
      const currentType = Number(raw.type);
      if (![2, 3].includes(currentType)) throw new AppError("BILL_SCENARIO_MISMATCH", "目标账单不是转账或信用卡还款");
      const extra = { ...billExtra(raw) };
      const currentAdj = Number(extra.transfee ?? 0);
      const currentInputMoney = inputBillMoney(raw.money, currentAdj);
      const inputMoney = patch.money ?? currentInputMoney;
      const adj = patch.money !== undefined || patch.fee !== undefined || patch.discount !== undefined
        ? billAdjustment(
            inputMoney,
            patch.fee ?? (patch.discount !== undefined ? 0 : Math.max(currentAdj, 0)),
            patch.discount ?? (patch.fee !== undefined ? 0 : Math.max(-currentAdj, 0)),
          )
        : currentAdj;
      const fromAssetId = normalizeAssetId(patch.fromAssetId ?? String(raw.fromid), true);
      const targetAssetId = normalizeAssetId(patch.targetAssetId ?? String(raw.targetid), true);
      if (fromAssetId === targetAssetId) throw new AppError("INVALID_TRANSFER_ASSETS", "转出与转入资产不能相同");
      const assets = await this.loadCatalog("assets", "", false, () => this.client.listAssets(session, true));
      const from = assets.find((a) => String(a.id) === fromAssetId);
      const target = assets.find((a) => String(a.id) === targetAssetId);
      if (!from || !target) throw new AppError("ASSET_NOT_FOUND", "转出或转入资产不存在");

      if (patch.bookId !== undefined) raw.bookid = normalizeBookId(patch.bookId);
      if (patch.time !== undefined) raw.time = patch.time;
      if (patch.remark !== undefined) raw.remark = patch.remark;
      raw.type = (patch.creditRepayment ?? currentType === 3) ? 3 : 2;
      raw.money = storedBillMoney(inputMoney, adj);
      raw.fromid = fromAssetId;
      raw.targetid = targetAssetId;
      raw.cateid = "-1";
      raw.assetid = "-1";
      raw.userid = session.uid;
      raw.updatetime = Math.floor(this.now() / 1000);
      raw.status = 2;
      extra.transfee = adj;
      if (patch.tagIds !== undefined) extra.tags = patch.tagIds.map(normalizeTagId);
      if (patch.excludeFromIncomeExpense !== undefined || patch.excludeFromBudget !== undefined) {
        extra.flag = resolveBillFlag(extra.flag, patch);
      }
      raw.extra = extra;
      for (const field of DISPLAY_FIELDS) delete raw[field];
      raw.fromact = String(from.name ?? "");
      raw.targetact = String(target.name ?? "");
      raw.descinfo = `${String(from.name ?? "")}->${String(target.name ?? "")}`;

      const bills = await this.syncChanges(session, [raw], "update");
      return { bill: bills[0]! };
    });
  }

  /** 创建、修改或删除退款子账单。 */
  async createRefund(
    input: { sourceBillId: string; money: number; time?: number; assetId?: string | null; remark?: string; tagIds?: string[] },
    opts: WriteOptions = {},
  ) {
    const sourceId = normalizeBillId(input.sourceBillId);
    requireMoney(input.money, "退款金额");
    return this.runWrite(opts.requestId, "create_refund", input, opts.expectedBills, async (session) => {
      const sourceRow = this.store.getBill(sourceId);
      if (!sourceRow) throw new AppError("BILL_NOT_FOUND", "退款源账单不存在");
      const sourceRaw = cachedRawBill(sourceRow);
      if (![0, 5].includes(Number(sourceRaw.type))) throw new AppError("BILL_SCENARIO_MISMATCH", "退款源账单必须是支出或待报销");
      const prevIds = new Set(refundRelationshipMap(sourceRaw).keys());
      const assetId = input.assetId === undefined ? normalizeAssetId(String(sourceRaw.assetid ?? "-1")) : normalizeAssetId(input.assetId);
      const payload: Record<string, unknown> = {
        money: input.money,
        time: input.time ?? Math.max(Math.floor(this.now() / 1000), Number(sourceRaw.time) + 1),
      };
      if (assetId !== "-1") payload.assetid = assetId;
      if (input.remark) payload.remark = input.remark;
      if (input.tagIds?.length) payload.tags = input.tagIds.map(normalizeTagId);

      await this.client.refundBill(session, sourceId, payload);
      await this.readBack(session);
      const afterSource = this.store.getBill(sourceId);
      if (!afterSource) throw new AppError("WRITE_CONFIRMATION_FAILED", "退款后未确认源账单");
      const newIds = [...refundRelationshipMap(cachedRawBill(afterSource)).keys()].filter((id) => !prevIds.has(id));
      if (newIds.length !== 1) throw new AppError("WRITE_CONFIRMATION_FAILED", "退款后未确认唯一的新退款子账单");
      return { bill: this.verifyRefund(newIds[0]!, sourceId, payload) };
    });
  }

  async updateRefund(
    refundBillId: string,
    patch: { money?: number; time?: number; assetId?: string | null; remark?: string; tagIds?: string[] },
    opts: WriteOptions = {},
  ) {
    const id = normalizeBillId(refundBillId);
    return this.runWrite(opts.requestId, "update_refund", { refundBillId: id, patch }, opts.expectedBills, async (session) => {
      const row = this.store.getBill(id);
      if (!row) throw new AppError("BILL_NOT_FOUND", "退款账单不存在");
      const raw = cachedRawBill(row);
      if (Number(raw.type) !== 20) throw new AppError("BILL_SCENARIO_MISMATCH", "目标账单不是退款账单");
      const sourceId = normalizeBillId(String(billExtra(raw).refundsid ?? ""));
      const money = patch.money ?? Number(raw.money);
      requireMoney(money, "退款金额");
      const assetId = patch.assetId === undefined ? normalizeAssetId(String(raw.assetid ?? "-1")) : normalizeAssetId(patch.assetId);
      const tagIds = (patch.tagIds ?? tagIdsFrom(raw)).map(normalizeTagId);
      const payload: Record<string, unknown> = {
        billid: id,
        money,
        time: patch.time ?? Number(raw.time),
      };
      if (assetId !== "-1") payload.assetid = assetId;
      const remark = patch.remark ?? String(raw.remark ?? "");
      if (remark) payload.remark = remark;
      if (tagIds.length > 0) payload.tags = tagIds;

      await this.client.refundBill(session, sourceId, payload);
      await this.readBack(session);
      return { bill: this.verifyRefund(id, sourceId, payload) };
    });
  }

  private verifyRefund(id: string, sourceId: string, payload: Record<string, unknown>) {
    const source = this.store.getBill(sourceId);
    const row = this.store.getBill(id);
    const bill = row && toPublicBill(cachedRawBill(row));
    if (!source || !bill || bill.type !== 20 || bill.refundSourceBillId !== sourceId ||
        refundRelationshipMap(cachedRawBill(source)).get(id) !== payload.money ||
        bill.money !== payload.money || bill.time !== payload.time || bill.remark !== (payload.remark ?? "") ||
        bill.assetId !== (payload.assetid ?? null) || fingerprint(bill.tagIds) !== fingerprint(payload.tags ?? [])) {
      throw new AppError("WRITE_CONFIRMATION_FAILED", "退款内容或关联金额与提交值不符");
    }
    return bill;
  }

  async deleteRefund(refundBillId: string, opts: WriteOptions = {}) {
    const id = normalizeBillId(refundBillId);
    return this.runWrite(opts.requestId, "delete_refund", { refundBillId: id }, opts.expectedBills, async (session) => {
      const row = this.store.getBill(id);
      if (!row) throw new AppError("BILL_NOT_FOUND", "退款账单不存在");
      if (Number(row.type) !== 20) throw new AppError("BILL_SCENARIO_MISMATCH", "目标账单不是退款账单");
      await this.deleteAndVerify(session, [id]);
      return { deleted: true, refundBillId: id };
    });
  }

  /** 报销待报销账单（type 5）、删除单条报销入账或按源账单取消全部报销。 */
  async reimburseBills(
    input: {
      sourceBillIds: string[];
      money: number;
      assetId?: string | null;
      time?: number;
      remark?: string;
      tagIds?: string[];
      confirmReimbursementUpgrade?: boolean;
    },
    opts: WriteOptions = {},
  ) {
    if (input.sourceBillIds.length === 0) throw new AppError("INVALID_SOURCE_BILLS", "sourceBillIds 不能为空");
    const ids = input.sourceBillIds.map(normalizeBillId);
    if (new Set(ids).size !== ids.length) throw new AppError("INVALID_SOURCE_BILLS", "sourceBillIds 不能重复");
    requireMoney(input.money, "报销金额");
    return this.runWrite(opts.requestId, "reimburse_bills", input, opts.expectedBills, async (session) => {
      const sources = ids.map((id) => {
        const row = this.store.getBill(id);
        if (!row) throw new AppError("BILL_NOT_FOUND", `待报销源账单 ${id} 不存在`);
        const raw = cachedRawBill(row);
        if (Number(raw.type) !== 5) throw new AppError("BILL_SCENARIO_MISMATCH", `账单 ${id} 不是待报销支出（type=5）`);
        const existing = reimbursementRelationshipMap(raw);
        return { id, raw, prevTotal: relationshipTotal(existing), prevIds: new Set(existing.keys()) };
      });
      sources.sort((a, b) => Number(a.raw.time) - Number(b.raw.time) || a.id.localeCompare(b.id));
      const allocations: Record<string, { money: number }> = {};
      let remaining = input.money;
      for (const [index, src] of sources.entries()) {
        const refunded = relationshipTotal(refundRelationshipMap(src.raw));
        const available = Math.max(0, decimalSubtract(decimalSubtract(Number(src.raw.money), refunded), src.prevTotal));
        const part = index === sources.length - 1 ? remaining : Math.min(available, remaining);
        allocations[src.id] = { money: part };
        remaining = decimalSubtract(remaining, part);
      }
      const req = {
        allocations,
        assetId: normalizeAssetId(input.assetId, false),
        time: input.time ?? Math.floor(this.now() / 1000),
        remark: input.remark,
        tagIds: (input.tagIds ?? []).map(normalizeTagId),
      };
      try {
        await this.client.reimburseBills(session, req);
      } catch (error) {
        if (error instanceof AppError && error.code === "QIANJI_REIMBURSEMENT_UPGRADE_REQUIRED") {
          if (!input.confirmReimbursementUpgrade) {
            throw new AppError(
              "QIANJI_REIMBURSEMENT_UPGRADE_REQUIRED",
              "钱迹账号需要迁移新版报销，请确认后传 confirmReimbursementUpgrade=true 重试",
            );
          }
          await this.client.upgradeReimbursement(session);
          await this.client.reimburseBills(session, req);
        } else {
          throw error;
        }
      }
      await this.readBack(session);
      const bills: PublicBill[] = [];
      const allocated = new Map<string, number>();
      for (const src of sources) {
        const after = this.store.getBill(src.id);
        if (!after) throw new AppError("WRITE_CONFIRMATION_FAILED", `报销后未确认源账单 ${src.id}`);
        const raw = cachedRawBill(after);
        bills.push(toPublicBill(raw));
        const relations = reimbursementRelationshipMap(raw);
        const added = new Map([...relations].filter(([id]) => !src.prevIds.has(id)));
        const amount = allocations[src.id]!.money;
        if (relationshipTotal(added) !== amount ||
            decimalSubtract(relationshipTotal(relations), src.prevTotal) !== amount) {
          throw new AppError("WRITE_CONFIRMATION_FAILED", "报销金额与新增关联记录不一致");
        }
        for (const [id, part] of added) allocated.set(id, decimalAdd(allocated.get(id) ?? 0, part));
      }
      for (const [id, total] of allocated) {
        const row = this.store.getBill(id);
        if (!row || !isReimbursementBillType(row.type) || row.money !== total) {
          throw new AppError("WRITE_CONFIRMATION_FAILED", "报销入账缺失或与分摊金额不符");
        }
        const bill = toPublicBill(cachedRawBill(row));
        if ((input.assetId !== undefined && bill.assetId !== (req.assetId === "-1" ? null : req.assetId)) ||
            (input.time !== undefined && bill.time !== input.time) ||
            (input.remark !== undefined && bill.remark !== input.remark) ||
            (input.tagIds !== undefined && fingerprint(bill.tagIds) !== fingerprint(req.tagIds))) {
          throw new AppError("WRITE_CONFIRMATION_FAILED", "报销入账字段与提交内容不符");
        }
        bills.push(bill);
      }
      return { bills };
    });
  }

  async deleteReimbursement(reimbursementBillId: string, opts: WriteOptions = {}) {
    const id = normalizeBillId(reimbursementBillId);
    return this.runWrite(opts.requestId, "delete_reimbursement", { reimbursementBillId: id }, opts.expectedBills, async (session) => {
      const row = this.store.getBill(id);
      if (!row) throw new AppError("BILL_NOT_FOUND", "报销入账账单不存在");
      if (!isReimbursementBillType(Number(row.type))) throw new AppError("BILL_SCENARIO_MISMATCH", "目标账单不是报销入账子账单");
      await this.deleteAndVerify(session, [id]);
      return { deleted: true, reimbursementBillId: id };
    });
  }

  async cancelReimbursements(sourceBillIds: string[], opts: WriteOptions = {}) {
    if (sourceBillIds.length === 0) throw new AppError("INVALID_SOURCE_BILLS", "sourceBillIds 不能为空");
    const ids = sourceBillIds.map(normalizeBillId);
    return this.runWrite(opts.requestId, "cancel_reimbursements", { sourceBillIds: ids }, opts.expectedBills, async (session) => {
      await this.client.cancelReimbursement(session, ids);
      await this.readBack(session);
      const bills = ids.map((id) => {
        const row = this.store.getBill(id);
        if (!row || reimbursementRelationshipMap(cachedRawBill(row)).size) {
          throw new AppError("WRITE_CONFIRMATION_FAILED", "取消报销未确认");
        }
        return toPublicBill(cachedRawBill(row));
      });
      return { bills };
    });
  }

  /** 上传单张图片并做七牛回执 + CDN 像素校验。 */
  async uploadBillImage(imageBase64: string, opts: WriteOptions = {}) {
    const bytes = decodeImageBase64(imageBase64);
    const id = await imageIdentity(bytes);
    return this.runWrite(opts.requestId, "upload_bill_image", { sha256: id.sha256 }, undefined, async (session) => {
      const image = await this.client.uploadBillImage(session, bytes);
      return { image };
    });
  }

  /** 将已核验的上传回执图片关联到账单（支持 append / replace，最多 6 张）。 */
  async setBillImages(
    input: { billId: string; mode: "append" | "replace"; uploadRequestIds: string[] },
    opts: WriteOptions = {},
  ) {
    const billId = normalizeBillId(input.billId);
    return this.runWrite(opts.requestId, "set_bill_images", input, opts.expectedBills, async (session) => {
      const keys: string[] = [];
      for (const reqId of input.uploadRequestIds) {
        const receipt = this.getOperationStatus(reqId);
        const image = receipt.result?.image as Record<string, unknown> | undefined;
        if (
          receipt.state !== "confirmed" ||
          receipt.tool !== "upload_bill_image" ||
          !image ||
          typeof image.imageKey !== "string" ||
          image.storageVerified !== true ||
          image.pixelsVerified !== true
        ) {
          throw new AppError("IMAGE_REFERENCE_UNVERIFIED", `上传回执 ${reqId} 未通过内容核验`);
        }
        keys.push(image.imageKey);
      }
      const row = this.store.getBill(billId);
      if (!row) throw new AppError("BILL_NOT_FOUND", `账单 ${billId} 不存在`);
      const raw = cachedRawBill(row);
      const existing = Array.isArray(raw.images) ? raw.images.map(String) : [];
      const images = [...new Set([...(input.mode === "append" ? existing : []), ...keys])];
      if (images.length > 6) throw new AppError("IMAGE_LIMIT_EXCEEDED", "单笔账单最多关联 6 张图片");
      const next: Record<string, unknown> = { ...raw, images, status: 2, updatetime: Math.floor(this.now() / 1000) };
      for (const field of DISPLAY_FIELDS) delete next[field];
      const bills = await this.syncChanges(session, [next], "update");
      return { bill: bills[0]! };
    });
  }

  // --- 内部核心辅助 ---

  private async ensureSynced(force: boolean): Promise<void> {
    if (!force && this.store.getSyncState() !== null) return;
    await this.sync({ full: false, refreshCatalogs: force });
  }

  private async runWrite<T extends Record<string, unknown>>(
    requestId: string | undefined,
    tool: string,
    args: Record<string, unknown>,
    expectedBills: ExpectedBill[] | undefined,
    action: (session: SessionAuth) => Promise<T>,
  ): Promise<T & { requestId: string; replayed?: boolean }> {
    if (!requestId?.trim()) throw new AppError("REQUEST_ID_REQUIRED", "写入必须提供非空 requestId");
    return this.store.exclusive(async () => {
      const now = () => Math.floor(this.now() / 1000);
      const { confirmReimbursementUpgrade, ...params } = args;
      const resume = tool === "reimburse_bills" && confirmReimbursementUpgrade === true;
      const argsHash = fingerprint({ tool, args: params });
      const existing = this.store.getReceipt(requestId);
      if (existing) {
        if (existing.tool !== tool || existing.argsHash !== argsHash) {
          throw new AppError("REQUEST_ID_CONFLICT", `requestId ${requestId} 已被不同参数占用`);
        }
        if (existing.state === "confirmed" && existing.resultJson) {
          return { ...(JSON.parse(existing.resultJson) as T), requestId, replayed: true };
        }
        if (existing.state === "awaitingConfirmation") {
          if (!resume) throw new AppError("QIANJI_REIMBURSEMENT_UPGRADE_REQUIRED", "请先确认报销升级");
        } else {
          throw new AppError("OPERATION_UNCERTAIN", `请求 ${requestId} 当前状态为 ${existing.state}，请先核查实际账目`);
        }
      }

      // 仅只读同步允许自动续期。校验后直接从同一份快照构建写入，禁止重放 action。
      const session = await this.withSession(async (auth) => {
        await this.pullBills(auth, false);
        return auth;
      });
      for (const item of expectedBills ?? []) {
        const row = this.store.getBill(normalizeBillId(item.billId));
        if (!row || billFingerprint(toPublicBill(cachedRawBill(row))) !== item.hash) {
          throw new AppError("BILL_CHANGED", `账单 ${item.billId} 已变化或不存在，请刷新重新核对`);
        }
      }
      if (!this.store.claimReceipt(requestId, tool, argsHash, now(), resume)) {
        throw new AppError("OPERATION_UNCERTAIN", "并发请求已占用该 requestId，请查询原回执");
      }
      try {
        const result = await action(session);
        this.store.finishReceipt(requestId, "confirmed", result, now());
        return { ...result, requestId };
      } catch (error) {
        const payload = toErrorPayload(error);
        const state = tool === "reimburse_bills" && !resume && payload.code === "QIANJI_REIMBURSEMENT_UPGRADE_REQUIRED"
          ? "awaitingConfirmation" : "uncertain";
        this.store.finishReceipt(requestId, state, payload, now());
        throw error;
      }
    });
  }

  private async readBack(session: SessionAuth) {
    this.store.invalidateCatalog("assets");
    await this.withSession(async (auth) => {
      if (auth.uid !== session.uid) throw new AppError("ACCOUNT_CHANGED", "回读账号发生变化，请核实账目");
      await this.pullBills(auth, false);
    });
  }

  private async syncChanges(session: SessionAuth, changelist: Record<string, unknown>[], kind: "create" | "update") {
    const result = await this.client.syncBills(session, { bills: { changelist } });
    assertSyncSucceeded(result, changelist.map((raw) => String(raw.id)), kind);
    await this.readBack(session);
    // 创建与更新时间可能由服务端改写，其余公开业务字段必须与提交值一致。
    const fields = ({ createTime: _created, updateTime: _updated, ...rest }: PublicBill) => rest;
    return changelist.map((raw) => {
      const row = this.store.getBill(String(raw.id));
      const bill = row && toPublicBill(cachedRawBill(row));
      if (!bill || fingerprint(fields(bill)) !== fingerprint(fields(toPublicBill(raw)))) {
        throw new AppError("WRITE_CONFIRMATION_FAILED", `账单 ${String(raw.id)} 回读与提交内容不一致`);
      }
      return bill;
    });
  }

  private async withSession<T>(fn: (session: SessionAuth) => Promise<T>): Promise<T> {
    let session = await this.ensureSession(false);
    try {
      return await fn(session);
    } catch (error) {
      if (error instanceof AppError && error.code === "QIANJI_TOKEN_INVALID") {
        session = await this.ensureSession(true);
        return await fn(session);
      }
      throw error;
    }
  }

  private async ensureSession(forceLogin: boolean): Promise<SessionAuth> {
    const existing = this.store.getSession();
    if (!forceLogin && existing) {
      return { uid: existing.uid, utoken: existing.utoken, devid: existing.devid };
    }
    const creds = this.getCredentials();
    if (!creds) {
      throw new AppError("QIANJI_NOT_CONFIGURED", "请先设置环境变量 QIANJI_ACCOUNT 与 QIANJI_PASSWORD");
    }
    const devid = existing?.devid || randomUUID();
    const login = await this.client.login(creds.account, creds.password, devid);
    const nowSec = Math.floor(this.now() / 1000);
    const saved = this.store.saveSession({
      uid: login.uid,
      utoken: login.utoken,
      devid,
      baseCurrency: existing?.baseCurrency ?? "CNY",
      userJson: JSON.stringify(login.user),
      updatedAt: nowSec,
    });
    if (!saved) throw new AppError("ACCOUNT_CHANGED", "该数据库已绑定其他钱迹账号，请为新账号使用独立数据库");
    return { uid: login.uid, utoken: login.utoken, devid };
  }

  private async pullBills(session: SessionAuth, full: boolean) {
    const initialLasttimes = full ? undefined : this.store.getSyncState()?.lasttimes;
    let bookid = GLOBAL_BOOK_ID;
    let pageoffset = 0;
    let pagesign = "";
    let finalLasttimes: unknown;
    const seenCursors = new Set<string>();
    const pages: PullPage[] = [];

    while (true) {
      const page = await this.client.pullBills(session, {
        bookid,
        pageoffset,
        pagesign,
        lasttimes: initialLasttimes,
      });
      pages.push(page);
      finalLasttimes = page.lasttimes;
      if (page.hasmore === 0) break;
      if (pages.length >= MAX_SYNC_PAGES) {
        throw new AppError("SYNC_PAGE_LIMIT_EXCEEDED", `同步超过 ${MAX_SYNC_PAGES} 页上限`);
      }
      const cursor = `${page.bookid}:${page.pageoffset}:${page.pagesign}`;
      if (seenCursors.has(cursor)) throw new AppError("SYNC_CURSOR_INVALID", "钱迹同步游标停滞");
      seenCursors.add(cursor);
      bookid = page.bookid;
      pageoffset = page.pageoffset;
      pagesign = page.pagesign;
    }

    if (finalLasttimes === undefined) {
      throw new AppError("SYNC_CURSOR_INVALID", "钱迹同步响应缺少 lasttimes");
    }

    const changes = pages.flatMap((p) => p.changes);
    const deletes = [...new Set(pages.flatMap((p) => p.deletes))];
    const syncedAt = Math.floor(this.now() / 1000);
    this.store.applySyncBatch({
      changes,
      deletes,
      lasttimes: finalLasttimes,
      syncedAt,
      replaceAll: full,
    });
    return {
      syncedAt,
      totalBills: this.store.countBills(),
      changesApplied: changes.length,
      deletesApplied: deletes.length,
    };
  }

  private async loadCatalog(
    kind: string,
    scope: string,
    force: boolean,
    fetchFn: () => Promise<Record<string, unknown>[]>,
  ): Promise<Record<string, unknown>[]> {
    const nowSec = Math.floor(this.now() / 1000);
    const cached = this.store.getCatalog(kind, scope);
    if (!force && cached && nowSec - cached.updatedAt < CATALOG_TTL_SECONDS) {
      return cached.data;
    }
    const fresh = await fetchFn();
    this.store.setCatalog(kind, scope, fresh, nowSec);
    return fresh;
  }
}

function defaultEnvCredentials(): Credentials | null {
  const account = process.env.QIANJI_ACCOUNT?.trim();
  const password = process.env.QIANJI_PASSWORD;
  if (!account || !password) return null;
  return { account, password };
}

function assertSyncSucceeded(result: SyncBillResult, expectedIds: string[], kind: "create" | "update" | "delete"): void {
  if (result.has_failed || result.conf_ids.length > 0) {
    throw new AppError("WRITE_CONFLICT", "钱迹返回同步冲突或失败", {
      confIds: result.conf_ids,
      hasFailed: result.has_failed,
    });
  }
  const confirmed = new Set(
    kind === "create"
      ? [...result.new_ids, ...result.update_ids]
      : kind === "update"
        ? [...result.update_ids, ...result.new_ids]
        : result.del_ids,
  );
  const missing = expectedIds.filter((id) => !confirmed.has(id));
  if (missing.length > 0) {
    throw new AppError("WRITE_PARTIAL", "部分账单未被钱迹确认", { missingIds: missing });
  }
}
