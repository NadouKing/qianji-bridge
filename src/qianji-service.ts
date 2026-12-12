import { manageDebt, debtDetails, manageInstallment, publicInstallment, verifyCreatedDebt, verifyDeletedDebt, type DebtCommand, type InstallmentCommand } from "./linked-finance.ts";
import { inTimeZone, validateTimeZone, timeZone, localTime, localDate, localSecond, startOfDay, nextDay, calendarDays, offsetSeconds } from "./time.ts";
import { randomUUID } from "node:crypto";
import type { CallToolResult, InputRequiredResult } from "@modelcontextprotocol/server";
import { OperationJournal, type ExpectedBill } from "./operation-journal.ts";
import { fingerprint } from "./fingerprint.ts";
import { decodeImageBase64, imageIdentity } from "./attachments.ts";
import { getCatalogObject, manageCatalog, type CatalogObjectKind, type CatalogCommand } from "./catalog-management.ts";
import { exportBillPages } from "./bill-export.ts";
import { readRecoveryBackup, remapBillAsset, recoveryFingerprint, saveRecoveryRecord } from "./bill-recovery.ts";

import {
  applyPatch,
  billAdjustment,
  billExtra,
  createBillId,
  currencyExtra,
  hasRefund,
  hasReimbursement,
  inputBillMoney,
  inspectWriteResult,
  normalizeAssetId,
  normalizeBillId,
  normalizeBookId,
  normalizeCategoryId,
  normalizeCategoryName,
  normalizeCategoryParentId,
  normalizeRequiredAssetId,
  normalizeTagColor,
  normalizeTagGroupId,
  normalizeTagId,
  normalizeTagName,
  patchWasApplied,
  refundPatchApplied,
  refundPayload,
  resolveBillFlag,
  refundRelationshipMap,
  reimbursementRelationshipMap,
  relationshipSourceId,
  relationshipTotal,
  requireNonnegativeMoney,
  requirePositiveMoney,
  publicUserId,
  storedBillMoney,
  tagIdsFrom,
  transferPatchApplied,
  validateRefundSource,
  type BillIdInput,
  type BookIdInput,
  type CreateBillInput,
  type CreateRefundInput,
  type CreateTransferInput,
  type DeleteBillInput,
  type BillStatisticsInput,
  type CurrencyConversionInput,
  type ListBillsInput,
  type ListBillsResult,
  type ReferenceIdInput,
  type ReimburseBillsInput,
  type UpdateBillPatch,
  type UpdateRefundPatch,
  type UpdateTransferPatch,
  MAX_BILL_CURSOR_LENGTH,
  MAX_MONEY,
  MAX_SEARCH_KEYWORD_LENGTH,
} from "./bill-rules.ts";

import {
  type DataStore,
  type BillFilters,
  type BillRow,
  type CatalogCache,
  type CatalogKind,
  type QianjiAccount,
} from "./data-store.ts";
import { AppError, safeError } from "./errors.ts";
import { binaryRound, decimalAdd, decimalDivide, decimalMultiply, decimalSubtract } from "./decimal.ts";
import {
  isCurrencySymbol,
  isOptionalPositiveLongId,
  isPositiveLongId,
} from "./ids.ts";
import {
  billSummary,
  cachedBillObject,
  categoryChildren,
  publicAssetGroups,
  publicAssetCurrency,
  publicBill,
  publicBook,
  publicCategory,
  publicCategoryIconGroup,
  publicCurrencyConversion,
  publicDebtAccount,
  publicTag,
  publicTagGroup,
  publicTagGroups,
} from "./qianji-mappers.ts";
import { QianjiClient, type BudgetPeriod, type PullPage, type SyncBillResult } from "./qianji-client.ts";
import { calculateBillStatistics, calculateBudgetBillAmounts, type StatisticsUnit } from "./bill-statistics.ts";
import { publicRepeatTask, repeatSchedule, validDate, type CreateRepeatTransferInput, type RepeatTaskInput, type RepeatTaskPatch } from "./repeat-tasks.ts";

interface CursorPayload {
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

interface AdvancedCursorPayload {
  v: 3;
  accountId: number;
  offset: number;
  filters: Omit<ListBillsInput, "cursor" | "limit">;
  limit: number;
}

interface ReferenceCatalog {
  assets: Record<string, unknown>[];
  categories: Record<string, unknown>[];
  tags: Record<string, unknown>[];
}

interface CatalogOptions {
  forceRefresh?: boolean;
  allowStale?: boolean;
}

interface PreparedBillUpdate {
  id: string;
  patch: UpdateBillPatch;
  raw: Record<string, unknown>;
  previousRaw: Record<string, unknown>;
  adjustment: number | undefined;
  expectedFlag: number;
  expectedStoredMoney: number | undefined;
  expectedCurrency: Record<string, unknown> | undefined;
  currencyChanged: boolean;
  tagIds: string[];
}

export interface GetBudgetInput {
  bookId?: string;
  period?: BudgetPeriod;
  includeDailyStatistics?: boolean;
}

export interface RecoverAssetBillsInput {
  oldAssetId: string;
  newAssetId: string;
  billIds: string[];
  currency: string;
  backupPath?: string;
  dryRun?: boolean;
  recreateMissing?: boolean;
}

export interface SetBudgetInput {
  bookId: string;
  period: BudgetPeriod;
  target: { kind: "total" } | { kind: "category"; categoryId: string };
  amount: number;
}

export interface CreateCategoryInput {
  bookId?: BookIdInput;
  name: string;
  type: 0 | 1;
  parentId?: ReferenceIdInput;
  icon?: string;
}

export interface CategoryRenameInput {
  categoryId: ReferenceIdInput;
  name: string;
}

export interface CategoryDeletionInput {
  categoryId: ReferenceIdInput;
  transferTo?: ReferenceIdInput;
  deleteBills?: boolean;
}

export interface TagGroupCreateInput {
  name: string;
}

export interface TagCreateInput {
  name: string;
  groupId?: string;
  color?: string;
}

export interface TagUpdateInput {
  tagId: string;
  name?: string;
  groupId?: string;
  color?: string;
}

export interface CreateMultipleCategoriesInput {
  bookId?: BookIdInput;
  parentId: ReferenceIdInput;
  type: 0 | 1;
  names: string[];
}

// 这些展示字段由钱迹服务端派生，更新完整对象前必须删除，随后按业务场景重新构造。
const DISPLAY_FIELDS = ["category", "fromact", "targetact", "paytype", "bookname"];
const GLOBAL_SYNC_BOOK_ID = "-1";
const USER_CACHE_TTL_MS = 4 * 60 * 60 * 1000;
const KNOWN_BILL_TYPES = new Set([0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 20, 21, 22]);
const MAX_SYNC_PAGES = 200;
const BILL_SCAN_LIMIT = 1_000_000_000;
const CATALOG_TTL_MS = {
  books: 12 * 60 * 60 * 1000,
  assets: 60 * 60 * 1000,
  categories: 30 * 60 * 1000,
  tags: 2 * 60 * 60 * 1000,
  currencies: 4 * 60 * 60 * 1000,
} as const;

/** 统一编排账号绑定、缓存读取、账单同步与写入。 */
export class MoneyTrackService {
  private readonly store: DataStore;
  private readonly client: QianjiClient;
  private readonly now: () => number;
  private readonly recoveryRoot?: string;
  private readonly operations?: OperationJournal;
  private readonly locks = new Map<string, Promise<void>>();
  // 仅记录本进程确认的同步；重启后保持未知，不把读取缓存的时间当作同步时间。
  private readonly billSyncTimes = new Map<number, number>();
  private readonly initializingAccounts = new Set<number>();
  private readonly initialSyncs = new Map<number, Promise<void>>();
  private readonly initialSyncFailures = new Map<number, AppError>();

  /** 创建业务服务，可注入时间函数验证缓存与日期边界。 */
  constructor(store: DataStore, client: QianjiClient, now: () => number = Date.now, options: { recoveryRoot?: string; operationsRoot?: string } = {}) {
    this.store = store;
    this.client = client;
    this.now = now;
    this.recoveryRoot = options.recoveryRoot;
    this.operations = options.operationsRoot ? new OperationJournal(options.operationsRoot) : undefined;
  }

  async operationStatus(accountId: number, requestId: string) {
    if (!this.operations) throw new AppError("OPERATIONS_NOT_CONFIGURED", "尚未配置私人操作回执目录");
    const account = await this.store.requireAccount(accountId);
    return this.operations.status(account.uid, requestId);
  }

  async exportBills(accountId: number, input: {format: "csv" | "json"; maxRows: number; bookId?: string; allBooks?: boolean; startTime?: number; endTime?: number; cursor?: string}) {
    return this.withBillAccount(accountId, account => exportBillPages(input.format, input.maxRows,
      (cursor, limit) => this.listBillsUnlocked(account, cursor ? { cursor } : {
        bookId: input.bookId, allBooks: input.allBooks, startTime: input.startTime, endTime: input.endTime, limit,
      }, limit), input.cursor));
  }

  private financeContext(account: QianjiAccount) {
    return {client:this.client,store:this.store,account,sync:()=>this.syncUnlocked(account),baseCurrency:async()=>requireBaseCurrency(await this.loadUserWithCurrencyConfig(account)),now:this.now()};
  }
  async getDebtDetails(accountId: number, id: string) {
    return this.withAccount(accountId, account => debtDetails(this.financeContext(account),id));
  }
  async manageDebt(accountId: number, command: DebtCommand) {
    if (!this.operations) throw new AppError("OPERATIONS_NOT_CONFIGURED", "借贷写入需要持久操作回执");
    return this.withBillAccount(accountId,account=>manageDebt(this.financeContext(account),command));
  }
  async verifyDebtCreation(accountId:number,requestId:string,args:Record<string,unknown>,expected:ExpectedBill[],debtId:string,expectedCashBalanceAfter:number) {
    if(!this.operations) throw new AppError("OPERATIONS_NOT_CONFIGURED","尚未配置持久回执");
    return this.withBillAccount(accountId,async account=>{
      const original=await this.operations!.writeAwaitingReview(account.uid,requestId,"manage_debt",{args,expected});
      const command=args.command as Extract<DebtCommand,{action:"create"}>;
      if(!command || command.action!=="create") throw new AppError("DEBT_REVIEW_UNSUPPORTED","仅复核借贷创建，不处理追加、还款、结清或删除");
      const verified=await verifyCreatedDebt(this.financeContext(account),command,debtId,expectedCashBalanceAfter,original.updatedAt);
      await this.operations!.recordWriteReview(account.uid,requestId,original,verified,"createdDebtMatched");
      return {operation:await this.operations!.status(account.uid,requestId),...verified};
    });
  }
  async verifyDebtDeletion(accountId:number,requestId:string,args:Record<string,unknown>,expected:ExpectedBill[],cashBalances:Array<{assetId:string;balance:number}>) {
    if(!this.operations) throw new AppError("OPERATIONS_NOT_CONFIGURED","尚未配置持久回执");
    return this.withBillAccount(accountId,async account=>{
      const original=await this.operations!.writeAwaitingReview(account.uid,requestId,"manage_debt",{args,expected});
      const command=args.command as Extract<DebtCommand,{action:"deleteSettled"}>;
      if(!command || command.action!=="deleteSettled") throw new AppError("DEBT_REVIEW_UNSUPPORTED","仅复核已结束的本金循环删除，不处理其他操作");
      const verified=await verifyDeletedDebt(this.financeContext(account),command,cashBalances);
      await this.operations!.recordWriteReview(account.uid,requestId,original,verified,"deletedDebtMatched");
      return {operation:await this.operations!.status(account.uid,requestId),...verified};
    });
  }
  async listInstallments(accountId: number) {
    return this.withAccount(accountId,async account=>(await this.client.listInstallments(account)).map(publicInstallment));
  }
  async manageInstallment(accountId: number, command: InstallmentCommand) {
    if (!this.operations) throw new AppError("OPERATIONS_NOT_CONFIGURED", "分期写入需要持久操作回执");
    return this.withBillAccount(accountId,account=>manageInstallment(this.financeContext(account),command));
  }
  async deleteUnusedRepeatTask(accountId: number, id: string, expectedVersion: string) {
    return this.withBillAccount(accountId, async account => {
      const task=(await this.loadRepeatTasks(account)).find(row=>String(row.id)===id);
      if (!task || publicUserId(task.userid)!==account.uid || fingerprint(task)!==expectedVersion) throw new AppError("REPEAT_VERSION_CONFLICT","周期任务不存在、不属于当前账号或版本已变化");
      const before=await this.scheduleSnapshot(account);
      if (Number(task.count)!==0 || before.bills.some(row=>[cachedBillObject(row).packid,cachedBillObject(row).importpackid].some(value=>Number(task.packid)>0 && String(value)===String(task.packid)))) throw new AppError("REPEAT_TASK_IN_USE","只删除尚未生成账单的周期设置");
      await this.client.deleteRepeatTask(account,id);
      if ((await this.loadRepeatTasks(account)).some(row=>String(row.id)===id)) throw writeConfirmationFailed("周期任务删除未确认");
      await this.syncUnlocked(account);
      const after=await this.scheduleSnapshot(account);
      const history=(rows:BillRow[])=>rows.map(row=>[row.id,fingerprint(publicBill(cachedBillObject(row)))]).sort();
      const balances=(rows:Record<string,unknown>[])=>rows.map(row=>[String(row.id),row.money]).sort();
      if (fingerprint(history(before.bills))!==fingerprint(history(after.bills)) || fingerprint(balances(before.assets))!==fingerprint(balances(after.assets))) throw writeConfirmationFailed("删除周期设置期间账单或余额发生变化");
      return {deleted:true,id};
    });
  }

  async getCatalogObject(accountId: number, kind: CatalogObjectKind, id: string, includeBalances = false) {
    return this.withAccount(accountId, account => getCatalogObject(this.client, account, kind, id, includeBalances, async () => requireBaseCurrency(await this.loadUserWithCurrencyConfig(account))));
  }

  async manageCatalog(accountId: number, command: CatalogCommand) {
    return this.withBillAccount(accountId, account => manageCatalog(this.client, this.store, account, command, () => this.syncUnlocked(account), async () => requireBaseCurrency(await this.loadUserWithCurrencyConfig(account))));
  }

  async uploadBillImage(accountId: number, imageBase64: string) {
    if (!this.operations) throw new AppError("OPERATIONS_NOT_CONFIGURED", "附件上传必须启用持久操作回执");
    const bytes = decodeImageBase64(imageBase64);
    await imageIdentity(bytes);
    return this.withAccount(accountId, account => this.client.uploadBillImage(account, bytes));
  }

  async setBillImages(accountId: number, input: { billId: string; mode: "append" | "replace"; uploadRequestIds: string[] }) {
    if (!this.operations) throw new AppError("OPERATIONS_NOT_CONFIGURED", "附件关联必须启用持久操作回执");
    return this.withBillAccount(accountId, async account => {
      const keys: string[] = [];
      for (const requestId of input.uploadRequestIds) {
        const status = await this.operations!.status(account.uid, requestId);
        const image = status.result?.structuredContent?.image;
        if (status.state !== "confirmed" || status.tool !== "upload_bill_image" || !image || typeof image !== "object"
          || typeof image.imageKey !== "string" || image.storageVerified !== true || image.pixelsVerified !== true) {
          throw new AppError("IMAGE_REFERENCE_UNVERIFIED", "只能关联本账号已完成内容核验的上传回执");
        }
        keys.push(image.imageKey);
      }
      await this.syncUnlocked(account);
      const row = await this.store.getBill(account.id, normalizeBillId(input.billId));
      if (!row) throw new AppError("BILL_NOT_FOUND", "账单不存在", 404);
      const raw = cachedBillObject(row);
      requireOwnedBill(raw, account.uid);
      await this.requireWritableBook(account, String(raw.bookid));
      if (![0, 1, 2, 3, 5].includes(Number(raw.type))) throw new AppError("BILL_SCENARIO_MISMATCH", "当前附件编辑仅支持普通收支、待报销、转账和还款");
      if (raw.images != null && (!Array.isArray(raw.images) || raw.images.some(item => typeof item !== "string"))) throw new AppError("IMAGE_REFERENCE_UNVERIFIED", "原账单图片结构无法安全保留");
      const images = [...new Set([...(input.mode === "append" ? (raw.images as string[] | null ?? []) : []), ...keys])];
      if (images.length > 6) throw new AppError("IMAGE_LIMIT_EXCEEDED", "当前附件编辑最多保留 6 张图片，不会自动删图");
      if (JSON.stringify(images) === JSON.stringify(raw.images ?? [])) return publicBill(raw);
      const next: Record<string,unknown> = { ...raw, images, status: 2, updatetime: Math.floor(this.now()/1000) };
      for (const field of DISPLAY_FIELDS) delete next[field];
      return this.withBusinessWrite(account, tagIdsFrom(raw), async () => {
        await this.acceptSyncBillResult(account, await this.client.syncBills(account, { bills: { changelist: [next] } }), [row.id]);
        await this.confirmWrite(() => this.syncUnlocked(account));
        const confirmed = await this.store.getBill(account.id, row.id);
        if (!confirmed) throw writeConfirmationFailed("附件关联后账单未查到");
        const after = cachedBillObject(confirmed);
        const stable = (bill: Record<string, unknown>) => {
          const { imageUrls: _images, updateTime: _time, ...fields } = publicBill(bill);
          return fingerprint(fields);
        };
        if (JSON.stringify(after.images ?? []) !== JSON.stringify(images) || stable(raw) !== stable(after)) throw writeConfirmationFailed("附件或原账单字段未核验通过，请查询原请求及账单");
        return publicBill(after);
      });
    });
  }

  async runOperation(accountId: number, requestId: string | undefined, tool: string, args: Record<string, unknown>,
    expected: ExpectedBill[] | undefined, action: () => Promise<CallToolResult | InputRequiredResult>) {
    if (!this.operations) {
      if (requestId || expected) throw new AppError("OPERATIONS_NOT_CONFIGURED", "请求防重需先配置 QIANJI_MCP_OPERATIONS_ROOT");
      return action();
    }
    if (!requestId) throw new AppError("REQUEST_ID_REQUIRED", "已启用持久防重，请为本次业务提供稳定 requestId");
    const account = await this.store.requireAccount(accountId);
    const payload = { args, expected: expected ?? [] };
    const beforeReimbursementConfirmation = tool === "reimburse_bills" && args.confirmReimbursementUpgrade === true
      ? { ...payload, args: { ...args, confirmReimbursementUpgrade: false } }
      : undefined;
    return this.operations.execute(account.uid, requestId, tool, payload, async () => {
      const restoringFromBackup = tool === "recover_asset_bills" && typeof args.backupPath === "string";
      const required = new Set<string>();
      const visit = (value: unknown) => {
        if (Array.isArray(value)) { value.forEach(visit); return; }
        if (!value || typeof value !== "object") return;
        for (const [key, child] of Object.entries(value)) {
          if (["billId", "sourceBillId", "refundBillId", "reimbursementBillId"].includes(key) && typeof child === "string") required.add(child);
          else if (["billIds", "sourceBillIds"].includes(key) && Array.isArray(child)) {
            if (!restoringFromBackup || key !== "billIds") child.forEach(id => required.add(String(id)));
          } else visit(child);
        }
      };
      visit(args);
      const hashes = new Map((expected ?? []).map(row => [row.billId, row.hash]));
      if (hashes.size !== (expected ?? []).length || [...required].some(id => !hashes.has(id))) {
        throw new AppError("EXPECTED_BILLS_REQUIRED", "修改及关联源账单必须提供 get_bills 返回的完整版本指纹");
      }
      if (hashes.size) {
        const snapshot = await this.getBills(accountId, [...hashes.keys()], true);
        if (snapshot.results.some(row => row.bill === null || row.fingerprint !== hashes.get(row.billId))) {
          throw new AppError("BILL_VERSION_CONFLICT", "账单已变化或无法读取，请重新核对后制定新请求");
        }
      }
    }, action, beforeReimbursementConfirmation);
  }

  /** Only a completed explicit rejection can be closed, never timeout, partial success or pending. */
  async verifyRejectedBillOperation(accountId: number, requestId: string, tool: string, args: Record<string,unknown>, expected: ExpectedBill[]) {
    if (!this.operations) throw new AppError("OPERATIONS_NOT_CONFIGURED", "尚未配置持久回执");
    const account=await this.store.requireAccount(accountId);
    const payload={args,expected};
    await this.operations.assertExplicitRejection(account.uid,requestId,tool,payload);
    if (!expected.length || new Set(expected.map(row=>row.billId)).size!==expected.length) throw new AppError("EXPECTED_BILLS_REQUIRED","需要原请求全部账单版本指纹");
    const current=await this.getBills(accountId,expected.map(row=>row.billId),true);
    if (current.results.some(row=>row.bill===null || row.fingerprint!==expected.find(item=>item.billId===row.billId)?.hash)) throw new AppError("BILL_VERSION_CONFLICT","原账单已变化，不能确认未执行");
    await this.operations.confirmExplicitRejection(account.uid,requestId,tool,payload);
    return {operation:await this.operations.status(account.uid,requestId),verifiedUnchangedBillIds:expected.map(row=>row.billId)};
  }

  async verifyFutureRepeatCreation(accountId:number,requestId:string,args:Record<string,unknown>,expected:ExpectedBill[],taskId:string) {
    if(!this.operations) throw new AppError("OPERATIONS_NOT_CONFIGURED","尚未配置持久回执");
    return this.withBillAccount(accountId,async account=>{
      const original=await this.operations!.writeAwaitingReview(account.uid,requestId,"create_repeat_task",{args,expected});
      const input=args as unknown as RepeatTaskInput;
      if(input.startDate<=localDate(this.now()/1000)) throw new AppError("REPEAT_REVIEW_UNSUPPORTED","只复核尚未到起始自然日的周期创建");
      const data:Record<string,unknown>={start:input.startDate,end:null,time:input.timeOfDay,repeat:repeatSchedule(input.schedule),bookid:input.bookId,fromid:input.fromAssetId,
        ...(input.targetAssetId?{targetid:input.targetAssetId}:{}),...(input.categoryId?{cateid:input.categoryId}:{}),money:storedBillMoney(input.money,billAdjustment(input.money,input.fee??0,0)),fee:input.fee??0,remark:input.remark,tags:[],images:[]};
      const comparable=(task:Record<string,unknown>)=>{const {id:_id,count:_count,...rest}=publicRepeatTask(task);return fingerprint(rest);};
      const wanted=comparable({id:taskId,type:input.type,status:1,count:0,data});
      const matches=(await this.loadRepeatTasks(account)).filter(task=>publicUserId(task.userid)===account.uid && Number(task.count)===0 && Number(task.createtime)>=original.updatedAt-60 && Number(task.createtime)<=original.updatedAt+5 && comparable(task)===wanted);
      if(matches.length!==1 || String(matches[0]!.id)!==taskId) throw new AppError("REPEAT_REVIEW_MISMATCH","未唯一匹配原请求时间窗内的未执行周期设置");
      const task=matches[0]!;
      await this.syncUnlocked(account);
      const rows=await this.store.listBills(account.id,{limit:BILL_SCAN_LIMIT});
      if(Number(task.packid)<=0 || rows.some(row=>[cachedBillObject(row).packid,cachedBillObject(row).importpackid].some(value=>String(value)===String(task.packid)))) throw new AppError("REPEAT_REVIEW_UNSUPPORTED","任务关联不明确或已经生成账单，不能仅凭设置解除门禁");
      const verified={...publicRepeatTask(task),version:fingerprint(task),generatedBillIds:[]};
      await this.operations!.recordWriteReview(account.uid,requestId,original,verified,"unexecutedFutureTaskMatched");
      return {operation:await this.operations!.status(account.uid,requestId),task:verified};
    });
  }

  /** 等待登录后仍在进行的账单同步结束，供服务关闭前安全释放存储。 */
  async close(): Promise<void> {
    await Promise.all(this.initialSyncs.values());
  }

  /** 使用浏览器计算的密码摘要绑定钱迹账号，且不持久化密码摘要。 */
  async bindAccount(patId: number, login: string | undefined, passwordMd5: string): Promise<void> {
    await this.withLock(`pat:${patId}`, async () => {
      const connection = await this.store.getPatConnection(patId);
      if (!connection) throw new AppError("PAT_NOT_FOUND", "PAT 不存在或已过期", 404);
      if (connection.accountId !== null) this.requireDataSyncNotRunning(connection.accountId);
      const suppliedLogin = login?.trim();
      if (connection.loginIdentifier && suppliedLogin && suppliedLogin !== connection.loginIdentifier) {
        throw new AppError("QIANJI_LOGIN_ACCOUNT_LOCKED", "登录账号与当前已连接账号不一致");
      }
      const effectiveLogin = connection.loginIdentifier ?? suppliedLogin;
      if (!effectiveLogin) throw new AppError("QIANJI_LOGIN_REQUIRED", "首次登录必须填写钱迹账号");
      const devid = connection.accountId === null
        ? randomUUID().toUpperCase()
        : (await this.store.requireAccount(connection.accountId)).devid;
      if (connection.accountId !== null) this.initializingAccounts.add(connection.accountId);
      let syncStarted = false;
      try {
        const result = await this.client.login(effectiveLogin, passwordMd5, devid);
        if (connection.uid !== null && connection.uid !== result.uid) {
          throw new AppError("QIANJI_ACCOUNT_MISMATCH", "重新登录的钱迹账号与当前绑定账号不一致");
        }
        const initialized = await this.client.initialize({
          id: connection.accountId ?? 0,
          uid: result.uid,
          utoken: result.utoken,
          devid,
        }, isVip(result.user, this.now()));
        if (String(initialized.user.id) !== result.uid) {
          throw new AppError("QIANJI_RESPONSE_INVALID", "钱迹登录初始化返回了不一致的用户 ID", 502);
        }
        const account = await this.store.bindPat(patId, result.uid, result.utoken, devid, effectiveLogin);
        const refreshedAtMs = this.now();
        await this.store.setUserCache(account.id, userWithConfig(initialized.user, initialized.userConfig), refreshedAtMs);
        await this.store.setCatalogCache(account.id, "books", "", initialized.books, refreshedAtMs);
        this.startInitialSync(account.id);
        syncStarted = true;
      } finally {
        if (connection.accountId !== null && !syncStarted) this.initializingAccounts.delete(connection.accountId);
      }
    });
  }

  /** 解绑当前 PAT，只有账号不再被其他 PAT 使用时才删除其全部本地数据。 */
  async unbindAccount(patId: number, accountId: number) {
    return this.withLock(`pat:${patId}`, async () => {
      this.requireDataSyncNotRunning(accountId);
      const result = await this.store.unbindPat(patId, accountId);
      if (result.localDataDeleted) this.initialSyncFailures.delete(accountId);
      return result;
    });
  }

  /** 返回当前账号时区；设置只影响本服务的自然日口径。 */
  async getTimeZone(accountId: number) {
    return this.withAccount(accountId, async () => ({ timeZone: timeZone() }));
  }
  async setTimeZone(accountId: number, zone: string) {
    return this.withAccount(accountId, async () => {
      const validated = validateTimeZone(zone);
      await this.store.setTimeZone(accountId, validated);
      return { timeZone: validated };
    });
  }

  async getUserInfo(accountId: number): Promise<Record<string, unknown>> {
    return this.withAccount(accountId, async (account) =>
      publicUser(await this.loadUserWithCurrencyConfig(account), this.now()),
    );
  }

  /** 返回当前账号可访问的账本，并按需刷新 12 小时持久化快照。 */
  async listBooks(accountId: number, includeHidden: boolean, nameKeyword?: string): Promise<Record<string, unknown>[]> {
    return this.withAccount(accountId, async (account) => {
      const books = await this.loadBooks(account);
      const keyword = nameKeyword?.trim().toLowerCase();
      return books.filter((book) =>
        (includeHidden || Number(book.visible ?? 1) === 1) &&
        (keyword === undefined || String(book.name ?? "").toLowerCase().includes(keyword))
      ).map(publicBook);
    });
  }

  /** 直接查询完整周期任务设置，不从历史账单猜测当前是否启用。 */
  async listRepeatTasks(accountId: number): Promise<Record<string, unknown>[]> {
    return this.withAccount(accountId, async (account) =>
      (await this.loadRepeatTasks(account)).map(task => ({...publicRepeatTask(task), version: fingerprint(task)})));
  }

  async createRepeatTask(accountId: number, input: RepeatTaskInput) {
    const adjustment = billAdjustment(input.money, input.fee ?? 0, 0);
    return this.withBillAccount(accountId, async account => {
      if (!validDate(input.startDate) || input.startDate <= localDate(this.now() / 1000)) throw new AppError("INVALID_REPEAT_START", "新任务必须从当前账号时区的未来日期开始");
      const data: Record<string, unknown> = {start: input.startDate, end: {date: null, count: null}, time: input.timeOfDay,
        repeat: repeatSchedule(input.schedule), bookid: normalizeBookId(input.bookId), fromid: normalizeRequiredAssetId(input.fromAssetId),
        ...(input.targetAssetId ? {targetid: normalizeRequiredAssetId(input.targetAssetId)} : {}),
        ...(input.categoryId ? {cateid: normalizeCategoryId(input.categoryId)} : {}),
        money: storedBillMoney(input.money, adjustment), fee: adjustment, remark: input.remark, billflag: 0, tags: [], images: [],
      };
      await this.validateRepeatData(account, input.type, data);
      const before = await this.scheduleSnapshot(account);
      const task = await this.client.submitRepeatTask(account, {type: input.type, count: 0, status: 0, createtime: 0, updatetime: 0, packid: 0, data});
      return this.confirmRepeatChange(account, task.id as string, input.type, data, before);
    });
  }

  async updateRepeatTask(accountId: number, taskId: string, expectedVersion: string, patch: RepeatTaskPatch) {
    return this.withBillAccount(accountId, async account => {
      const old = (await this.loadRepeatTasks(account)).find(task => task.id === normalizeBillId(taskId));
      if (!old) throw new AppError("REPEAT_TASK_NOT_FOUND", "周期任务不存在", 404);
      if (fingerprint(old) !== expectedVersion) throw new AppError("REPEAT_VERSION_CONFLICT", "周期任务已变化，请重新查询");
      if (![0, 1].includes(Number(old.status)) || ![0, 1, 2, 3, 5].includes(Number(old.type))) throw new AppError("REPEAT_TYPE_UNSUPPORTED", "当前任务状态或类型不支持修改");
      if (!Object.keys(patch).length) throw new AppError("INVALID_REPEAT_PATCH", "修改内容不能为空");
      const data = {...old.data as Record<string, unknown>};
      data.time = publicRepeatTask(old).timeOfDay;
      const money = patch.money ?? Number(publicRepeatTask(old).money);
      const fee = patch.fee ?? Number(data.fee ?? 0);
      data.money = storedBillMoney(money, billAdjustment(money, fee, 0)); data.fee = fee;
      if (patch.remark !== undefined) data.remark = patch.remark;
      if (patch.timeOfDay !== undefined) data.time = patch.timeOfDay;
      if (patch.schedule !== undefined) data.repeat = repeatSchedule(patch.schedule);
      await this.validateRepeatData(account, Number(old.type), data);
      const before = await this.scheduleSnapshot(account);
      await this.client.submitRepeatTask(account, {...old, data, updatetime: Math.floor(this.now()/1000)});
      return this.confirmRepeatChange(account, taskId, Number(old.type), data, before, old);
    });
  }

  private async validateRepeatData(account: QianjiAccount, type: number, data: Record<string, unknown>) {
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(data.time))) throw new AppError("INVALID_REPEAT_TIME", "周期时间必须为 HH:mm");
    requirePositiveMoney(inputBillMoney(data.money, Number(data.fee ?? 0)), "周期金额");
    const book = String(data.bookid), from = String(data.fromid), tags = Array.isArray(data.tags) ? data.tags.map(String) : [];
    if ([2, 3].includes(type)) {
      const refs = await this.validateTransferReferences(account, book, from, String(data.targetid), tags, type === 3);
      if (await this.resolvedAssetCurrency(account, refs.from) !== "CNY" || await this.resolvedAssetCurrency(account, refs.target) !== "CNY") throw new AppError("REPEAT_CURRENCY_UNSUPPORTED", "新周期编辑当前仅支持 CNY");
    } else {
      if (Number(data.fee ?? 0) !== 0) throw new AppError("REPEAT_FEE_UNSUPPORTED", "普通收支周期暂不支持手续费或优惠");
      await this.validateWriteReferences(account, book, type === 1 ? 1 : 0, String(data.cateid), from, tags);
      if (await this.assetCurrency(account, from) !== "CNY") throw new AppError("REPEAT_CURRENCY_UNSUPPORTED", "新周期编辑当前仅支持 CNY");
    }
  }

  private async scheduleSnapshot(account: QianjiAccount) {
    await this.syncUnlocked(account);
    return {bills: await this.store.listBills(account.id, {limit: BILL_SCAN_LIMIT}), assets: await this.client.listAssets(account, true)};
  }

  private async confirmRepeatChange(account: QianjiAccount, id: string, type: number, data: Record<string, unknown>, before: Awaited<ReturnType<MoneyTrackService["scheduleSnapshot"]>>, old?: Record<string, unknown>): Promise<Record<string, unknown> & {version: string; generatedBillIds: string[]}> {
    const task = (await this.loadRepeatTasks(account)).find(task => task.id === id);
    if (!task) throw writeConfirmationFailed("周期写入后未查到任务");
    const comparable = (task: Record<string, unknown>) => {const {count: _count, ...rest} = publicRepeatTask(task); return fingerprint(rest);};
    if (comparable(task) !== comparable({id, type, status: old?.status ?? task.status, data}) || (old && String(old.packid) !== String(task.packid))) throw writeConfirmationFailed("周期字段或历史关联编号不一致");
    await this.syncUnlocked(account);
    const afterBills = await this.store.listBills(account.id, {limit: BILL_SCAN_LIMIT});
    const map = new Map(afterBills.map(row => [row.id, row]));
    for (const row of before.bills) {
      if (!map.has(row.id) || fingerprint(publicBill(cachedBillObject(row))) !== fingerprint(publicBill(cachedBillObject(map.get(row.id)!)))) throw writeConfirmationFailed("周期操作期间历史账单发生变化，请核对");
    }
    const beforeIds = new Set(before.bills.map(row => row.id));
    const created = afterBills.filter(row => !beforeIds.has(row.id)).map(cachedBillObject);
    const relevant = new Set([String(data.fromid), String(data.targetid ?? "-1")]);
    const delta = new Map<string, number>();
    for (const bill of created) {
      if (![bill.assetid, bill.fromid, bill.targetid].some(value => relevant.has(String(value)))) continue;
      if (!task.packid || Number(task.packid) <= 0 || ![bill.packid, bill.importpackid].some(value => String(value) === String(task.packid)) || Number(bill.type) !== type || Number(bill.money) !== Number(data.money)) throw writeConfirmationFailed("出现无法归属或金额不符的新周期账单");
      const add = (asset: unknown, amount: number) => delta.set(String(asset), decimalAdd(delta.get(String(asset)) ?? 0, amount));
      if ([2,3].includes(type)) {
        const fee = Number(billExtra(bill).transfee ?? 0);
        if (fee !== Number(data.fee ?? 0)) throw writeConfirmationFailed("新周期账单费用不符");
        add(bill.fromid, -decimalAdd(Number(bill.money), Math.max(0, fee))); add(bill.targetid, decimalSubtract(Number(bill.money), Math.min(0, fee)));
      } else add(bill.assetid, type === 1 ? Number(bill.money) : -Number(bill.money));
    }
    const afterAssets = await this.client.listAssets(account, true);
    for (const assetId of relevant) {
      if (assetId === "-1") continue;
      const from = before.assets.find(row => String(row.id) === assetId), to = afterAssets.find(row => String(row.id) === assetId);
      if (!from || !to || Number(to.money) !== decimalAdd(Number(from.money), delta.get(assetId) ?? 0)) throw writeConfirmationFailed("周期操作后账户余额未核验通过");
    }
    await this.store.invalidateCatalogCache(account.id, "assets", "");
    return {...publicRepeatTask(task), version: fingerprint(task), generatedBillIds: created.filter(bill => Number(task.packid) > 0 && [bill.packid, bill.importpackid].some(value => String(value) === String(task.packid))).map(bill => String(bill.id))};
  }

  private async loadRepeatTasks(account: QianjiAccount): Promise<Record<string, unknown>[]> {
    // APK 刷新只请求 page=0，没有加载更多入口。真实服务忽略 page，返回完整任务目录。
    return this.client.listRepeatTasks(account);
  }

  /** 只创建固定金额的同币种转账周期设置，不立即创建账单。 */
  async createRepeatTransfer(accountId: number, input: CreateRepeatTransferInput): Promise<Record<string, unknown>> {
    const bookId = normalizeBookId(input.bookId ?? GLOBAL_SYNC_BOOK_ID);
    const fromId = normalizeRequiredAssetId(input.fromAssetId);
    const targetId = normalizeRequiredAssetId(input.targetAssetId);
    const fee = billAdjustment(input.money, input.fee ?? 0, 0);
    const weekdays = input.weekdays ?? [];
    const repeatType = input.repeatType ?? "week";
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.timeOfDay)
      || (repeatType === "week" ? weekdays.length === 0 : weekdays.length !== 0)
      || new Set(weekdays).size !== weekdays.length
      || weekdays.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) {
      throw new AppError("INVALID_REPEAT_SCHEDULE", "周期时间应为 HH:mm，星期应为 1 至 7 的非空无重复列表");
    }
    return this.withBillAccount(accountId, async (account) => {
      if (!validDate(input.startDate) || input.startDate <= localDate(this.now() / 1000)) {
        throw new AppError("INVALID_REPEAT_START", "新周期任务必须从当前账号时区的未来日期开始，不回补历史账单");
      }
      const tagIds = input.tagIds ?? [];
      const { from, target } = await this.validateTransferReferences(account, bookId, fromId, targetId, tagIds, false);
      if (await this.resolvedAssetCurrency(account, from) !== await this.resolvedAssetCurrency(account, target)) {
        throw new AppError("REPEAT_CURRENCY_UNSUPPORTED", "周期转账仅支持同币种资产");
      }
      const data = {
        start: input.startDate, time: input.timeOfDay, repeat: { type: repeatType, value: [...weekdays].sort() },
        bookid: bookId, cateid: 0, fromid: fromId, targetid: targetId,
        money: storedBillMoney(input.money, fee), fee, remark: input.remark,
        billflag: 0, tags: tagIds, images: [],
      };
      const existing = await this.loadRepeatTasks(account);
      if (existing.some((task) => task.type === 2 && task.status === 1
        && JSON.stringify(publicRepeatTask(task)) === JSON.stringify(publicRepeatTask({ id: task.id, type: 2, status: 1, count: task.count, data })))) {
        throw new AppError("REPEAT_TASK_EXISTS", "相同周期转账任务已存在，请查询现有任务，不要重复创建");
      }
      return this.withBusinessWrite(account, tagIds, async () => {
        const task = await this.client.submitRepeatTask(account, {
          type: 2, count: 0, status: 0, createtime: 0, updatetime: 0, packid: 0, data,
        });
        const confirmed = (await this.loadRepeatTasks(account)).find((item) => item.id === task.id);
        if (!confirmed) throw writeConfirmationFailed(`周期任务 ${String(task.id)} 创建后未查到；请查询任务，不得重试创建`);
        const actual = publicRepeatTask(confirmed);
        const expected = publicRepeatTask({ id: task.id, type: 2, status: confirmed.status, count: confirmed.count, data });
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          throw writeConfirmationFailed(`周期任务 ${String(task.id)} 回读字段与提交不一致；请查询任务，不得重试创建`);
        }
        return actual;
      });
    });
  }

  /** 保持原任务数据和历史账单，只按目标状态暂停或恢复。 */
  async setRepeatTaskEnabled(accountId: number, taskId: string, enabled: boolean): Promise<Record<string, unknown>> {
    const id = normalizeBillId(taskId);
    return this.withBillAccount(accountId, async (account) => {
      const before = (await this.loadRepeatTasks(account)).find((task) => task.id === id);
      if (!before) throw new AppError("REPEAT_TASK_NOT_FOUND", `周期任务不存在：${id}`, 404);
      const status = Number(before.status);
      if (status !== 0 && status !== 1) throw new AppError("REPEAT_TASK_NOT_TOGGLEABLE", `周期任务 ${id} 当前状态 ${status} 不支持暂停或恢复`);
      await this.requireWritableBook(account, String((before.data as Record<string, unknown>).bookid));
      if ((status === 1) === enabled) return publicRepeatTask(before);
      return this.withBusinessWrite(account, [], async () => {
        await this.client.toggleRepeatTask(account, id);
        const after = (await this.loadRepeatTasks(account)).find((task) => task.id === id);
        if (!after || Number(after.status) !== (enabled ? 1 : 0)
          || JSON.stringify(after.data) !== JSON.stringify(before.data)) {
          throw writeConfirmationFailed(`周期任务 ${id} 状态切换未确认；请重新查询，不得盲目再次切换`);
        }
        return publicRepeatTask(after);
      });
    });
  }

  /** 返回指定账本的成员 ID 和名称，用于账单及统计成员筛选。 */
  async listBookMembers(accountId: number, bookIdInput: BookIdInput = GLOBAL_SYNC_BOOK_ID): Promise<Record<string, unknown>[]> {
    const bookId = normalizeBookId(bookIdInput);
    return this.withAccount(accountId, async (account) => {
      await this.requireBook(account, bookId);
      return this.client.listBookMembers(account, bookId);
    });
  }

  /** 返回按自定义分组或资产类型组织的资产，分组标题本身不可选择。 */
  async listAssets(
    accountId: number,
    includeHidden: boolean,
    includeBalances = false,
    nameKeyword?: string,
  ): Promise<Record<string, unknown>[]> {
    return this.withAccount(accountId, async (account) => {
      const assets = await this.loadAssets(account);
      const keyword = nameKeyword?.trim().toLowerCase();
      const filtered = assets.filter((asset) =>
        (includeHidden || Number(asset.status ?? 0) === 0) &&
        (keyword === undefined || String(asset.name ?? "").toLowerCase().includes(keyword))
      );
      const baseCurrency = filtered.some((asset) => String(asset.currency ?? "").trim() === "")
        ? requireBaseCurrency(await this.loadUserWithCurrencyConfig(account))
        : "";
      return publicAssetGroups(filtered, includeBalances, baseCurrency, this.now());
    });
  }

  /** 独立查询借入或借出详情，不与普通资产快照聚合。 */
  async listDebtAccounts(
    accountId: number,
    direction: "borrowed" | "lent",
    status: "active" | "ended",
  ): Promise<Record<string, unknown>[]> {
    return this.withAccount(accountId, async (account) => {
      const baseCurrency = requireBaseCurrency(await this.loadUserWithCurrencyConfig(account));
      return (await this.client.listDebtAccounts(
        account,
        direction === "borrowed" ? 51 : 52,
        status === "active" ? 0 : 1,
      )).map((asset) => publicDebtAccount(asset, baseCurrency));
    });
  }

  /** 返回指定账本的分类，并按需刷新 30 分钟持久化快照。 */
  async listCategories(
    accountId: number,
    bookIdInput: BookIdInput = GLOBAL_SYNC_BOOK_ID,
    type: -1 | 0 | 1,
  ): Promise<Record<string, unknown>[]> {
    const bookId = normalizeBookId(bookIdInput);
    return this.withAccount(accountId, async (account) => {
      await this.requireBook(account, bookId);
      const categories = await this.loadCategories(account, bookId);
      return categories
        .filter((category) => type === -1 || Number(category.type ?? category.t) === type)
        .map(publicCategory);
    });
  }

  /** 一次提交创建一笔或多笔分类，写入后使本地分类快照失效。 */
  async createCategories(
    accountId: number,
    inputs: CreateCategoryInput[],
  ): Promise<{ categories: Record<string, unknown>[] }> {
    if (inputs.length === 0) throw new AppError("INVALID_CATEGORIES", "categories 不能为空");
    const normalized = inputs.map((input) => ({
      bookId: normalizeBookId(input.bookId ?? GLOBAL_SYNC_BOOK_ID),
      name: normalizeCategoryName(input.name),
      type: input.type,
      parentId: input.parentId === undefined ? undefined : normalizeCategoryParentId(input.parentId),
      icon: input.icon,
    }));
    return this.withBillAccount(accountId, async (account) => {
      for (const bookId of new Set(normalized.map((input) => input.bookId))) {
        await this.requireWritableBook(account, bookId);
      }
      return this.withCatalogWrite(account, "categories", inputs.length, async (markRemoteSuccess) => {
        const categories: Record<string, unknown>[] = [];
        for (const input of normalized) {
          const created = await this.client.createCategory(account, input);
          markRemoteSuccess();
          if (created) categories.push(publicCategory(created));
        }
        return { categories };
      });
    });
  }

  /** 一次提交批量重命名分类，写入后使本地分类快照失效。 */
  async updateCategories(
    accountId: number,
    updates: CategoryRenameInput[],
  ): Promise<{ categories: Array<{ categoryId: string; name: string }> }> {
    if (updates.length === 0) throw new AppError("INVALID_CATEGORY_UPDATES", "updates 不能为空");
    const ids = updates.map(({ categoryId }) => normalizeCategoryId(categoryId));
    if (new Set(ids).size !== ids.length) throw new AppError("INVALID_CATEGORY_UPDATES", "updates 不能包含重复 categoryId");
    const names = updates.map(({ name }) => normalizeCategoryName(name));
    return this.withBillAccount(accountId, async (account) =>
      this.withCatalogWrite(account, "categories", updates.length, async (markRemoteSuccess) => {
        const contexts = await this.loadWritableCategoryContexts(account, ids);
        const categories: Array<{ categoryId: string; name: string }> = [];
        for (const [index] of updates.entries()) {
          const categoryId = ids[index]!;
          const name = names[index]!;
          await this.client.updateCategory(account, categoryId, name, contexts.get(categoryId)!);
          markRemoteSuccess();
          categories.push({ categoryId, name });
        }
        return { categories };
      }),
    );
  }

  /** 一次提交批量删除分类，可把账单转移到其他分类或连同账单一起删除。 */
  async deleteCategories(
    accountId: number,
    deletions: CategoryDeletionInput[],
  ): Promise<{ deleted: Array<{ categoryId: string; transferredTo?: string; billsDeleted: boolean }> }> {
    if (deletions.length === 0) throw new AppError("INVALID_CATEGORY_DELETIONS", "deletions 不能为空");
    const ids = deletions.map(({ categoryId }) => normalizeCategoryId(categoryId));
    if (new Set(ids).size !== ids.length) throw new AppError("INVALID_CATEGORY_DELETIONS", "deletions 不能包含重复 categoryId");
    const transfers = deletions.map((deletion) => {
      const transferTo = deletion.transferTo === undefined ? undefined : normalizeCategoryId(deletion.transferTo);
      if (transferTo !== undefined && ids.includes(transferTo)) {
        throw new AppError("INVALID_CATEGORY_TRANSFER", "不能把账单转移到本批次待删除的分类");
      }
      if (transferTo !== undefined && deletion.deleteBills === true) {
        throw new AppError("INVALID_CATEGORY_TRANSFER", "转移账单与删除账单不能同时选择");
      }
      return transferTo;
    });
    return this.withBillAccount(accountId, async (account) =>
      this.withCatalogWrite(account, "categories", deletions.length, async (markRemoteSuccess) => {
        const deleted: Array<{ categoryId: string; transferredTo?: string; billsDeleted: boolean }> = [];
        for (const [index, deletion] of deletions.entries()) {
          const categoryId = ids[index]!;
          const transferTo = transfers[index];
          await this.client.deleteCategory(account, categoryId, {
            transferTo,
            deleteBills: deletion.deleteBills === true,
          });
          markRemoteSuccess();
          deleted.push({
            categoryId,
            ...(transferTo !== undefined ? { transferredTo: transferTo } : {}),
            billsDeleted: deletion.deleteBills === true,
          });
        }
        return { deleted };
      }, true),
    );
  }

  /** 返回删除分类会影响的账单数量，不修改任何远端数据。 */
  async checkCategoryDeletion(
    accountId: number,
    categoryIdInput: ReferenceIdInput,
  ): Promise<{ categoryId: string; billCount: number }> {
    const categoryId = normalizeCategoryId(categoryIdInput);
    return this.withAccount(accountId, async (account) => {
      const check = await this.client.deleteCategoryCheck(account, categoryId);
      return { categoryId, billCount: check.count };
    });
  }

  /** 移动分类或调整层级，父分类传 `-1` 时提升为一级分类。 */
  async moveCategory(
    accountId: number,
    categoryIdInput: ReferenceIdInput,
    parentIdInput: ReferenceIdInput,
  ): Promise<{ categoryId: string; parentId: string }> {
    const categoryId = normalizeCategoryId(categoryIdInput);
    const parentId = normalizeCategoryParentId(parentIdInput);
    if (parentId === categoryId) throw new AppError("INVALID_CATEGORY_PARENT", "父分类不能是分类本身");
    return this.withBillAccount(accountId, async (account) =>
      this.withCatalogWrite(account, "categories", 1, async (markRemoteSuccess) => {
        const contexts = await this.loadWritableCategoryContexts(account, parentId === "-1" ? [categoryId] : [categoryId, parentId]);
        const source = contexts.get(categoryId)!;
        if (parentId !== "-1") {
          const parent = contexts.get(parentId)!;
          if (!["-1", "0"].includes(parent.parentId) || parent.bookId !== source.bookId || parent.type !== source.type) {
            throw new AppError("INVALID_CATEGORY_PARENT", "目标必须是同账本、同收支类型的一级分类");
          }
        }
        if (parentId === "-1" || ["-1", "0"].includes(source.parentId)) await this.client.changeCategoryLevel(account, categoryId, parentId);
        else await this.client.moveCategory(account, categoryId, parentId);
        markRemoteSuccess();
        return { categoryId, parentId };
      }),
    );
  }

  /** 按给定 ID 顺序重排分类，写入后使本地分类快照失效。 */
  async reorderCategories(
    accountId: number,
    orderedIds: string[],
  ): Promise<{ orderedCategoryIds: string[] }> {
    if (orderedIds.length === 0) throw new AppError("INVALID_CATEGORY_ORDER", "orderedCategoryIds 不能为空");
    const ids = orderedIds.map(normalizeCategoryId);
    if (new Set(ids).size !== ids.length) {
      throw new AppError("INVALID_CATEGORY_ORDER", "orderedCategoryIds 不能包含重复 ID");
    }
    return this.withBillAccount(accountId, async (account) =>
      this.withCatalogWrite(account, "categories", 1, async (markRemoteSuccess) => {
        await this.client.reorderCategories(account, ids);
        markRemoteSuccess();
        return { orderedCategoryIds: ids };
      }),
    );
  }

  /** 返回分类图标分组，图标库内容较少且稳定，不做本地快照。 */
  async listCategoryIcons(accountId: number): Promise<Record<string, unknown>[]> {
    return this.withAccount(accountId, async (account) =>
      (await this.client.listCategoryIcons(account)).map(publicCategoryIconGroup),
    );
  }

  /** 一次提交批量创建指定真实一级分类下的子分类。 */
  async createMultipleCategories(
    accountId: number,
    input: CreateMultipleCategoriesInput,
  ): Promise<{ categories: Record<string, unknown>[]; repeats: unknown[] }> {
    const bookId = normalizeBookId(input.bookId ?? GLOBAL_SYNC_BOOK_ID);
    const parentId = normalizeCategoryId(input.parentId);
    const names = input.names.map((name) => normalizeCategoryName(name));
    if (names.length === 0) throw new AppError("INVALID_CATEGORY_NAMES", "names 不能为空");
    return this.withBillAccount(accountId, async (account) =>
      this.withCatalogWrite(account, "categories", 1, async (markRemoteSuccess) => {
        await this.requireWritableBook(account, bookId);
        const result = await this.client.submitMultipleCategories(account, {
          bookId,
          parentId,
          type: input.type,
          names,
        });
        markRemoteSuccess();
        return { categories: result.list.map(publicCategory), repeats: result.repeats };
      }),
    );
  }

  /** 返回按钱迹分组组织的标签，分组标题本身不可选择。 */
  async listTags(accountId: number, status: -1 | 1 | 2): Promise<Record<string, unknown>[]> {
    return this.withAccount(accountId, async (account) => {
      const tags = await this.loadTags(account);
      return publicTagGroups(tags.filter((tag) => status === -1 || Number(tag.status ?? 1) === status));
    });
  }

  /** 一次提交创建一个或多个标签组，写入后使本地标签快照失效。 */
  async createTagGroups(
    accountId: number,
    groups: TagGroupCreateInput[],
  ): Promise<{ groups: Record<string, unknown>[] }> {
    if (groups.length === 0) throw new AppError("INVALID_TAG_GROUPS", "groups 不能为空");
    const names = groups.map(({ name }) => normalizeTagName(name));
    return this.withBillAccount(accountId, async (account) =>
      this.withCatalogWrite(account, "tags", groups.length, async (markRemoteSuccess) => {
        const created: Record<string, unknown>[] = [];
        for (const name of names) {
          const group = await this.client.createTagGroup(account, name);
          markRemoteSuccess();
          if (group) created.push(publicTagGroup(group));
        }
        return { groups: created };
      }),
    );
  }

  /** 一次提交批量删除标签组，写入后使本地标签快照失效。 */
  async deleteTagGroups(
    accountId: number,
    groupIds: string[],
  ): Promise<{ deletedGroupIds: string[] }> {
    if (groupIds.length === 0) throw new AppError("INVALID_TAG_GROUP_DELETIONS", "groupIds 不能为空");
    const ids = groupIds.map(normalizeTagId);
    if (new Set(ids).size !== ids.length) {
      throw new AppError("INVALID_TAG_GROUP_DELETIONS", "groupIds 不能包含重复 ID");
    }
    return this.withBillAccount(accountId, async (account) =>
      this.withCatalogWrite(account, "tags", groupIds.length, async (markRemoteSuccess) => {
        for (const groupId of ids) {
          await this.client.deleteTagGroup(account, groupId);
          markRemoteSuccess();
        }
        return { deletedGroupIds: ids };
      }),
    );
  }

  /** 一次提交创建一个或多个标签，写入后使本地标签快照失效。 */
  async createTags(
    accountId: number,
    tags: TagCreateInput[],
  ): Promise<{ tags: Record<string, unknown>[] }> {
    if (tags.length === 0) throw new AppError("INVALID_TAGS", "tags 不能为空");
    const normalized = tags.map((tag) => ({
      name: normalizeTagName(tag.name),
      groupId: tag.groupId === undefined ? undefined : normalizeTagGroupId(tag.groupId),
      color: normalizeTagColor(tag.color),
    }));
    return this.withBillAccount(accountId, async (account) =>
      this.withCatalogWrite(account, "tags", tags.length, async (markRemoteSuccess) => {
        const created: Record<string, unknown>[] = [];
        for (const tag of normalized) {
          const result = await this.client.createTag(account, tag);
          markRemoteSuccess();
          if (result) created.push(publicTag(result));
        }
        return { tags: created };
      }),
    );
  }

  /** 一次提交批量修改标签名称、所属组或颜色，写入后使本地标签快照失效。 */
  async updateTags(
    accountId: number,
    updates: TagUpdateInput[],
  ): Promise<{ tags: Array<{ tagId: string; name?: string; groupId?: string; color?: string }> }> {
    if (updates.length === 0) throw new AppError("INVALID_TAG_UPDATES", "updates 不能为空");
    const ids = updates.map(({ tagId }) => normalizeTagId(tagId));
    if (new Set(ids).size !== ids.length) throw new AppError("INVALID_TAG_UPDATES", "updates 不能包含重复 tagId");
    const normalized = updates.map((update, index) => {
      if (update.name === undefined && update.groupId === undefined && update.color === undefined) {
        throw new AppError("INVALID_TAG_UPDATES", "updates 每项至少提供 name、groupId 或 color 之一");
      }
      return {
        tagId: ids[index]!,
        name: update.name === undefined ? undefined : normalizeTagName(update.name),
        groupId: update.groupId === undefined ? undefined : normalizeTagGroupId(update.groupId),
        color: normalizeTagColor(update.color),
      };
    });
    return this.withBillAccount(accountId, async (account) =>
      this.withCatalogWrite(account, "tags", updates.length, async (markRemoteSuccess) => {
        // submit 接口是全字段覆盖；强制读取，避免用陈旧缓存覆盖用户在 App 的修改。
        const current = await this.loadTags(account, { forceRefresh: true, allowStale: false });
        const merged = normalized.map((update) => {
          const tag = current.find((candidate) => String(candidate.id) === update.tagId);
          if (!tag) throw crossAccount("标签");
          return {
            name: update.name ?? String(tag.name ?? ""),
            groupId: update.groupId ?? String(tag.groupId ?? ""),
            color: update.color ?? (tag.color == null ? null : String(tag.color)),
          };
        });
        const tags: Array<{ tagId: string; name?: string; groupId?: string; color?: string }> = [];
        for (const [index, update] of normalized.entries()) {
          await this.client.updateTag(account, update.tagId, merged[index]!);
          markRemoteSuccess();
          tags.push({
            tagId: update.tagId,
            ...(update.name !== undefined ? { name: update.name } : {}),
            ...(update.groupId !== undefined ? { groupId: update.groupId } : {}),
            ...(update.color !== undefined ? { color: update.color } : {}),
          });
        }
        return { tags };
      }),
    );
  }

  /** 一次提交批量删除标签，写入后使本地标签快照失效。 */
  async deleteTags(accountId: number, tagIds: string[]): Promise<{ deletedTagIds: string[] }> {
    if (tagIds.length === 0) throw new AppError("INVALID_TAG_DELETIONS", "tagIds 不能为空");
    const ids = tagIds.map(normalizeTagId);
    if (new Set(ids).size !== ids.length) throw new AppError("INVALID_TAG_DELETIONS", "tagIds 不能包含重复 ID");
    return this.withBillAccount(accountId, async (account) =>
      this.withCatalogWrite(account, "tags", tagIds.length, async (markRemoteSuccess) => {
        for (const tagId of ids) {
          await this.client.deleteTag(account, tagId);
          markRemoteSuccess();
        }
        return { deletedTagIds: ids };
      }),
    );
  }

  /** 一次提交批量归档标签，写入后使本地标签快照失效。 */
  async archiveTags(accountId: number, tagIds: string[]): Promise<{ archivedTagIds: string[] }> {
    if (tagIds.length === 0) throw new AppError("INVALID_TAG_ARCHIVES", "tagIds 不能为空");
    const ids = tagIds.map(normalizeTagId);
    if (new Set(ids).size !== ids.length) throw new AppError("INVALID_TAG_ARCHIVES", "tagIds 不能包含重复 ID");
    return this.withBillAccount(accountId, async (account) =>
      this.withCatalogWrite(account, "tags", tagIds.length, async (markRemoteSuccess) => {
        for (const tagId of ids) {
          await this.client.archiveTag(account, tagId);
          markRemoteSuccess();
        }
        return { archivedTagIds: ids };
      }),
    );
  }

  /** 按给定 ID 顺序重排标签，写入后使本地标签快照失效。 */
  async reorderTags(
    accountId: number,
    orderedTagIds: string[],
  ): Promise<{ orderedTagIds: string[] }> {
    if (orderedTagIds.length === 0) throw new AppError("INVALID_TAG_ORDER", "orderedTagIds 不能为空");
    const ids = orderedTagIds.map(normalizeTagId);
    if (new Set(ids).size !== ids.length) {
      throw new AppError("INVALID_TAG_ORDER", "orderedTagIds 不能包含重复 ID");
    }
    return this.withBillAccount(accountId, async (account) =>
      this.withCatalogWrite(account, "tags", 1, async (markRemoteSuccess) => {
        await this.client.reorderTags(account, ids);
        markRemoteSuccess();
        return { orderedTagIds: ids };
      }),
    );
  }

  /** 按给定 ID 顺序重排标签组，写入后使本地标签快照失效。 */
  async reorderTagGroups(
    accountId: number,
    orderedGroupIds: string[],
  ): Promise<{ orderedGroupIds: string[] }> {
    if (orderedGroupIds.length === 0) throw new AppError("INVALID_TAG_GROUP_ORDER", "orderedGroupIds 不能为空");
    const ids = orderedGroupIds.map(normalizeTagId);
    if (new Set(ids).size !== ids.length) {
      throw new AppError("INVALID_TAG_GROUP_ORDER", "orderedGroupIds 不能包含重复 ID");
    }
    return this.withBillAccount(accountId, async (account) =>
      this.withCatalogWrite(account, "tags", 1, async (markRemoteSuccess) => {
        await this.client.reorderTagGroups(account, ids);
        markRemoteSuccess();
        return { orderedGroupIds: ids };
      }),
    );
  }

  /** 强制刷新当前账号的用户、账单及全部目录快照。 */
  async refreshCache(accountId: number, fullBillSync = false): Promise<{
    userRefreshed: true;
    bookCount: number;
    visibleBookCount: number;
    hiddenBookCount: number;
    assetCount: number;
    categoryCount: number;
    tagCount: number;
    billCount: number;
  }> {
    this.requireDataSyncNotRunning(accountId);
    return this.withAccount(accountId, async (account) => {
      this.requireDataSyncNotRunning(account.id);
      const retryingInitialSync = this.initialSyncFailures.delete(account.id);
      if (retryingInitialSync) this.initializingAccounts.add(account.id);
      try {
        await this.loadUser(account, true);
        await this.syncUnlocked(account, fullBillSync);
      } catch (error) {
        if (retryingInitialSync) this.initialSyncFailures.set(account.id, this.initialSyncFailure(error));
        throw error;
      } finally {
        if (retryingInitialSync) this.initializingAccounts.delete(account.id);
      }
      const options: CatalogOptions = { forceRefresh: true, allowStale: false };
      const books = await this.loadBooks(account, options);
      const [assets, tags, _currencies, categories] = await Promise.all([
        this.loadAssets(account, options),
        this.loadTags(account, options),
        this.loadCurrencies(account, options),
        Promise.all(books.map((book) => this.loadCategories(account, String(book.bookid), options))),
      ]);
      const visibleBookCount = books.filter((book) => Number(book.visible ?? 1) === 1).length;
      return {
        userRefreshed: true,
        bookCount: books.length,
        visibleBookCount,
        hiddenBookCount: books.length - visibleBookCount,
        assetCount: assets.length,
        categoryCount: categories.reduce(
          (count, items) => count + items.reduce((total, category) => total + 1 + categoryChildren(category).length, 0),
          0,
        ),
        tagCount: tags.length,
        billCount: await this.store.countBills(account.id),
      };
    });
  }

  /** 增量同步账单后执行筛选，并使用键集游标返回账单摘要。 */
  async listBills(accountId: number, input: ListBillsInput): Promise<ListBillsResult> {
    return this.withBillAccount(accountId, account => this.listBillsUnlocked(account, input));
  }

  private async listBillsUnlocked(
    account: QianjiAccount,
    input: ListBillsInput,
    pageLimitOverride?: number,
  ): Promise<ListBillsResult> {
    if (input.cursor && hasExplicitBillFilters(input)) {
      throw new AppError("INVALID_CURSOR_ARGUMENTS", "使用 cursor 时不能同时传入其他筛选或分页参数");
    }
    const advancedCursor = input.cursor?.startsWith("c3_")
      ? decodeAdvancedCursor(input.cursor, account.id)
      : undefined;
    if (advancedCursor) {
      return this.listBillsAdvanced(
        account,
        advancedCursor.filters,
        advancedCursor.offset,
        pageLimitOverride ?? advancedCursor.limit,
      );
    }
    if (usesAdvancedBillFilters(input)) {
      const { cursor: _cursor, limit = 20, ...filters } = input;
      return this.listBillsAdvanced(account, filters, 0, pageLimitOverride ?? limit);
    }
    const decoded = input.cursor ? decodeCursor(input.cursor, account.id) : undefined;
    const bookId = decoded
      ? decoded.bookId
      : input.allBooks
        ? undefined
        : normalizeBookId(input.bookId ?? GLOBAL_SYNC_BOOK_ID);
    if (bookId !== undefined) await this.requireBook(account, bookId);
    if (await this.store.getSyncState(account.id) === undefined) await this.syncUnlocked(account);
    const limit = pageLimitOverride ?? decoded?.limit ?? input.limit ?? 20;
    const startTime = decoded?.startTime ?? input.startTime;
    const endTime = decoded?.endTime ?? input.endTime;
    const createStartTime = decoded?.createStartTime ?? input.createStartTime;
    const createEndTime = decoded?.createEndTime ?? input.createEndTime;
    const type = decoded?.type ?? input.type;
    const categoryId = decoded?.categoryId ?? (
      input.categoryId === undefined ? undefined : normalizeCategoryId(input.categoryId)
    );
    const tagId = decoded?.tagId ?? input.tagId;
    const remarkKeyword = (decoded?.remarkKeyword ?? input.remarkKeyword)?.trim();
    const assetId = decoded?.assetId ?? (
      input.assetId === undefined ? undefined : normalizeAssetId(input.assetId)
    );
    const fromAssetId = decoded?.fromAssetId ?? (
      input.fromAssetId === undefined ? undefined : normalizeAssetId(input.fromAssetId)
    );
    const targetAssetId = decoded?.targetAssetId ?? (
      input.targetAssetId === undefined ? undefined : normalizeAssetId(input.targetAssetId)
    );
    const filters: BillFilters = {
      bookId,
      startTime,
      endTime,
      createStartTime,
      createEndTime,
      type,
      categoryId,
      tagId,
      remarkKeyword,
      assetId,
      fromAssetId,
      targetAssetId,
      limit,
      cursor: decoded ? { time: decoded.time, id: decoded.id } : undefined,
    };
    const rows = await this.store.listBills(account.id, filters);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      bills: page.map(billSummary),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({
              v: 2,
              accountId: account.id,
              time: last.time,
              id: last.id,
              bookId,
              startTime,
              endTime,
              createStartTime,
              createEndTime,
              type,
              categoryId,
              tagId,
              remarkKeyword,
              assetId,
              fromAssetId,
              targetAssetId,
              limit,
            })
          : null,
    };
  }

  /** 对 APK 完整本地搜索条件执行一次统一筛选，默认简单查询仍走存储层键集分页。 */
  private async listBillsAdvanced(
    account: QianjiAccount,
    input: Omit<ListBillsInput, "cursor" | "limit">,
    offset: number,
    limit: number,
  ): Promise<ListBillsResult> {
    const normalized = normalizeAdvancedBillFilters(input);
    const bookId = normalized.allBooks ? undefined : normalizeBookId(normalized.bookId ?? GLOBAL_SYNC_BOOK_ID);
    if (bookId !== undefined) await this.requireBook(account, bookId);
    if (await this.store.getSyncState(account.id) === undefined) await this.syncUnlocked(account);

    let categoryIds = normalized.categoryIds?.map(normalizeCategoryId);
    if (categoryIds && normalized.includeSubcategories !== false) {
      const books = bookId === undefined ? await this.loadBooks(account) : [{ bookid: bookId }];
      const categories = (await Promise.all(books.map((book) => this.loadCategories(account, String(book.bookid))))).flat();
      const selected = new Set(categoryIds);
      for (const category of categories) {
        const id = String(category.id ?? category.cateid);
        if (!selected.has(id)) continue;
        for (const child of categoryChildren(category)) selected.add(String(child.id ?? child.cateid));
      }
      categoryIds = [...selected];
    }
    const baseCurrency = normalized.currency ? requireBaseCurrency(await this.loadUserWithCurrencyConfig(account)) : undefined;
    const rows = await this.store.listBills(account.id, {
      bookId,
      startTime: normalized.startTime,
      endTime: normalized.endTime,
      createStartTime: normalized.createStartTime,
      createEndTime: normalized.createEndTime,
      remarkKeyword: normalized.remarkKeyword,
      fromAssetId: normalized.fromAssetId,
      targetAssetId: normalized.targetAssetId,
      limit: BILL_SCAN_LIMIT,
    });
    const filtered = rows
      .map((row) => ({ row, raw: cachedBillObject(row) }))
      .filter(({ row, raw }) => advancedBillMatches(raw, row, { ...normalized, categoryIds }, baseCurrency));
    const direction = normalized.sort?.endsWith("Asc") ? 1 : -1;
    const byMoney = normalized.sort?.startsWith("money") ?? false;
    filtered.sort((left, right) => {
      const compared = byMoney
        ? billMainMoney(left.raw, left.row.money, left.row.type) - billMainMoney(right.raw, right.row.money, right.row.type)
        : left.row.time - right.row.time;
      if (compared !== 0) return direction * compared;
      if (/^\d+$/.test(left.row.id) && /^\d+$/.test(right.row.id)) {
        const a = BigInt(left.row.id);
        const b = BigInt(right.row.id);
        return a === b ? 0 : direction * (a < b ? -1 : 1);
      }
      return direction * left.row.id.localeCompare(right.row.id);
    });
    const page = filtered.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    return {
      bills: page.map(({ row }) => billSummary(row)),
      nextCursor: nextOffset < filtered.length
        ? encodeAdvancedCursor({
            v: 3,
            accountId: account.id,
            offset: nextOffset,
            filters: normalized,
            limit,
          })
        : null,
    };
  }

  /** 在账号完成首次同步后返回一条完整的本地账单。 */
  async getBill(accountId: number, billId: BillIdInput): Promise<Record<string, unknown>> {
    return this.withBillAccount(accountId, async (account) => {
      const id = normalizeBillId(billId);
      if (await this.store.getSyncState(account.id) === undefined) await this.syncUnlocked(account);
      const bill = await this.store.getBill(account.id, id);
      if (!bill) throw new AppError("BILL_NOT_FOUND", "账单不存在", 404);
      return publicBill(cachedBillObject(bill));
    });
  }

  /** Resolve the image from an account-scoped bill before accessing the CDN. */
  async getBillWithImage(accountId: number, billId: BillIdInput, imageIndex?: number) {
    const bill = await this.getBill(accountId, billId);
    if (imageIndex === undefined) return { bill };
    const imageUrl = Array.isArray(bill.imageUrls) ? bill.imageUrls[imageIndex - 1] : undefined;
    if (typeof imageUrl !== "string") return { bill, image: { index: imageIndex, status: "notFound" as const } };

    try {
      const attachment = await this.client.readBillImage(imageUrl);
      return { bill, image: { index: imageIndex, status: "included" as const }, attachment };
    } catch (error) {
      return {
        bill,
        image: {
          index: imageIndex,
          status: "unavailable" as const,
          errorCode: error instanceof AppError ? error.code : "IMAGE_HTTP_ERROR",
        },
      };
    }
  }

  /** 一次账号锁内读取所选完整详情，可先同步账单而不强制刷新全部目录。 */
  async getBills(accountId: number, billIds: BillIdInput[], refresh = false) {
    const ids = [...new Set(billIds.map(normalizeBillId))];
    if (billIds.length < 1 || billIds.length > 100) {
      throw new AppError("INVALID_BILL_IDS", "每批提供 1 至 100 个账单 ID");
    }
    return this.withBillAccount(accountId, async (account) => {
      const needsSync = refresh || await this.store.getSyncState(account.id) === undefined;
      if (needsSync) await this.syncUnlocked(account);
      const results = [];
      for (const billId of ids) {
        const row = await this.store.getBill(account.id, billId);
        const bill = row ? publicBill(cachedBillObject(row)) : null;
        results.push({ billId, bill, fingerprint: bill === null ? null : fingerprint(bill) });
      }
      return {
        results,
        cache: {
          readAt: Math.floor(this.now() / 1000),
          lastSyncedAt: this.billSyncTimes.get(account.id) ?? null,
          refreshed: needsSync,
        },
      };
    });
  }

  /** 按 APK 主报表固定结构聚合本地账单，不提供任意分组。 */
  async getBillStatistics(accountId: number, input: BillStatisticsInput): Promise<Record<string, unknown>> {
    return this.withBillAccount(accountId, async (account) => {
      if (await this.store.getSyncState(account.id) === undefined) await this.syncUnlocked(account);
      const bookId = input.allBooks ? undefined : normalizeBookId(input.bookId ?? GLOBAL_SYNC_BOOK_ID);
      const selectedBook = bookId === undefined ? undefined : await this.requireBook(account, bookId);
      const books = bookId === undefined ? await this.loadBooks(account) : [selectedBook ?? { bookid: bookId }];
      const allRows = await this.store.listBills(account.id, { limit: BILL_SCAN_LIMIT });
      const range = statisticsRange(input, books, allRows, this.now());
      const rows = allRows.filter((row) =>
        (bookId === undefined || row.bookid === bookId) && row.time >= range.startTime && row.time <= range.endTime
      );
      const categories = (await Promise.all(books.map((book) => this.loadCategories(account, String(book.bookid))))).flat();
      let categoryIds = input.categoryIds?.map(normalizeCategoryId);
      if (categoryIds && input.includeSubcategories !== false) {
        const selected = new Set(categoryIds);
        for (const category of categories) {
          if (!selected.has(String(category.id ?? category.cateid))) continue;
          for (const child of categoryChildren(category)) selected.add(String(child.id ?? child.cateid));
        }
        categoryIds = [...selected];
      }
      const baseCurrency = requireBaseCurrency(await this.loadUserWithCurrencyConfig(account));
      const currency = input.currency === undefined ? undefined : normalizeCurrencySymbol(input.currency, "统计币种");
      return calculateBillStatistics({
        rows,
        allRows,
        categories,
        startTime: range.startTime,
        endTime: range.endTime,
        unit: range.unit,
        baseCurrency,
        currency,
        memberIds: input.memberIds,
        tagIds: input.tagIds,
        tagMatch: input.tagMatch,
        categoryIds,
        nowMs: this.now(),
      });
    });
  }

  /** 按 APK 预算页口径聚合官方预算定义和本地账单。 */
  async getBudget(accountId: number, input: GetBudgetInput): Promise<Record<string, unknown>> {
    return this.withBillAccount(accountId, async (account) => {
      const bookId = normalizeBookId(input.bookId ?? GLOBAL_SYNC_BOOK_ID);
      const book = bookId === GLOBAL_SYNC_BOOK_ID
        ? (await this.loadBooks(account)).find((candidate) => String(candidate.bookid) === bookId)
        : await this.requireBook(account, bookId);
      const range = budgetBookRange(book);
      const nowMs = this.now();
      const period = resolveBudgetPeriod(input.period, range, nowMs);
      const budgets = await this.client.listBudgets(account, bookId, period.filter, range);
      if (await this.store.getSyncState(account.id) === undefined) await this.syncUnlocked(account);
      const allRows = await this.store.listBills(account.id, { limit: BILL_SCAN_LIMIT });
      const rows = allRows.filter((row) =>
        row.bookid === bookId && row.time >= period.startTime && row.time <= period.endTime
      );
      return calculateBudget({
        budgets,
        categories: await this.loadCategories(account, bookId),
        rows,
        allRows,
        period,
        currency: requireBaseCurrency(await this.loadUserWithCurrencyConfig(account)),
        includeDailyStatistics: input.includeDailyStatistics === true,
        nowMs,
      });
    });
  }

  /** 修改单项预算；提交后回读，其他总预算和分类额度必须保持。 */
  async setBudget(accountId: number, input: SetBudgetInput): Promise<SetBudgetInput> {
    const bookId = normalizeBookId(input.bookId);
    requireNonnegativeMoney(input.amount, "预算额度");
    if (!input.period) throw new AppError("INVALID_BUDGET_PERIOD", "设置预算必须指定期间");
    if (!input.target || !["total", "category"].includes(input.target.kind)) {
      throw new AppError("INVALID_BUDGET_TARGET", "必须指定总预算或分类预算");
    }
    const categoryId = input.target.kind === "category" ? normalizeCategoryId(input.target.categoryId) : undefined;
    return this.withBillAccount(accountId, async (account) => {
      const book = await this.requireBook(account, bookId, { forceRefresh: true, allowStale: false });
      await this.requireWritableBook(account, bookId);
      const range = budgetBookRange(book);
      const period = resolveBudgetPeriod(input.period, range, this.now()).filter;
      if (categoryId !== undefined) {
        const roots = await this.loadCategories(account, bookId, { forceRefresh: true, allowStale: false });
        const found = roots.flatMap((root) => [root, ...categoryChildren(root)])
          .find((category) => String(category.id) === categoryId);
        if (!found || Number(found.type) !== 0) throw new AppError("INVALID_BUDGET_CATEGORY", "预算分类必须是指定账本中的支出分类");
      }
      const key = (item: Record<string, unknown>) => Number(item.flag) === 1 ? "total" : `category:${item.cateid}`;
      const targetKey = categoryId === undefined ? "total" : `category:${categoryId}`;
      const before = await this.client.listBudgets(account, bookId, period, range);
      const keys = new Set<string>();
      const changes = before.map((item) => {
        const flag = Number(item.flag);
        const itemKey = key(item);
        if (![1, 2].includes(flag) || String(item.bookid) !== bookId || keys.has(itemKey)) {
          throw new AppError("QIANJI_RESPONSE_INVALID", "预算列表包含未知种类、其他账本或重复项，拒绝覆盖", 502);
        }
        keys.add(itemKey);
        const amount = Number(item.money);
        requireNonnegativeMoney(amount, "现有预算额度");
        return {
          ...(flag === 2 ? { categoryId: normalizeCategoryId(String(item.cateid)) } : {}),
          amount: itemKey === targetKey ? input.amount : amount,
          ...(item.budgetid && String(item.budgetid) !== "-1" ? { budgetId: String(item.budgetid) } : {}),
        };
      });
      if (!keys.has(targetKey)) changes.push({ ...(categoryId ? { categoryId } : {}), amount: input.amount });
      return this.withBusinessWrite(account, [], async () => {
        try {
          // APK 输入分类额度 0 时从完整列表移除该项；发送 money=0 的分类会被上游拒绝。
          await this.client.submitBudget(account, bookId, period,
            changes.filter((change) => change.categoryId === undefined || change.amount > 0), range);
        } catch (error) {
          const cause = safeError(error);
          throw new AppError(cause.code, `${cause.message}。预算写入结果未确认，请先用 get_budget 回读，勿直接重试。`, cause.httpStatus);
        }
        try {
          const after = await this.client.listBudgets(account, bookId, period, range);
          const actual = after.find((item) => key(item) === targetKey);
          if (Number(actual?.money ?? 0) !== input.amount) throw new AppError("BUDGET_CONFIRMATION_MISMATCH", "目标预算额度与提交值不同，请用 get_budget 核对");
          const others = (items: Record<string, unknown>[]) => JSON.stringify(items
            .filter((item) => key(item) !== targetKey && Number(item.money) !== 0)
            .map((item) => [key(item), Number(item.money)]).sort(([a], [b]) => String(a).localeCompare(String(b))));
          if (others(before) !== others(after)) throw new AppError("BUDGET_CONFIRMATION_MISMATCH", "其他预算发生变化，可能有并发编辑，请用 get_budget 核对；不要自动覆盖");
        } catch (error) {
          throw new AppError("WRITE_CONFIRMATION_FAILED", `预算已提交，但回读确认失败：${safeError(error).message}。请调用 get_budget 核对，操作不会自动回滚，不得盲目重试。`, 502);
        }
        return { bookId, period, target: input.target, amount: input.amount };
      });
    });
  }

  /** 一次提交创建一笔或多笔普通收入、支出或待报销支出。 */
  async createBills(accountId: number, inputs: CreateBillInput[]): Promise<{ bills: Record<string, unknown>[] }> {
    if (inputs.length === 0) throw new AppError("INVALID_BILLS", "bills 不能为空");
    return this.withBillAccount(accountId, async (account) => {
      const maxTagCount = Math.max(0, ...inputs.map((input) => input.tagIds?.length ?? 0));
      return this.withBusinessWrite(account, Array(maxTagCount).fill(""), async () => {
        const now = Math.floor(this.now() / 1000);
        const bills: Record<string, unknown>[] = [];
        const billIds = new Set<string>();
        for (const input of inputs) {
          const bookId = normalizeBookId(input.bookId ?? GLOBAL_SYNC_BOOK_ID);
          const categoryId = normalizeCategoryId(input.categoryId);
          const assetId = input.assetId === undefined ? "-1" : normalizeAssetId(input.assetId);
          const tagIds = input.tagIds ?? [];
          if (input.type === 1 && input.reimbursable) throw new AppError("INVALID_REIMBURSABLE", "收入不能标记为待报销");
          if (input.type === 1 && (input.discount ?? 0) > 0) {
            throw new AppError("BILL_ADJUSTMENT_UNSUPPORTED", "普通支出只支持优惠，收入不支持手续费或优惠");
          }
          const adjustment = billAdjustment(input.money, 0, input.discount ?? 0);
          const sourceStoredMoney = storedBillMoney(input.money, adjustment);
          const flag = resolveBillFlag(0, input);
          await this.validateWriteReferences(account, bookId, input.type, categoryId, assetId, tagIds);
          const targetCurrency = await this.assetCurrency(account, assetId);
          if (input.currencyConversion && !input.currencyConversion.sourceCurrency) {
            throw new AppError("SOURCE_CURRENCY_REQUIRED", "普通账单的 currencyConversion 必须提供 sourceCurrency");
          }
          const sourceCurrency = input.currencyConversion?.sourceCurrency ?? targetCurrency;
          const curr = sourceCurrency
            ? await this.buildCurrencyExtra(
                account,
                sourceCurrency,
                input.money,
                targetCurrency,
                adjustment,
                input.currencyConversion,
                false,
              )
            : undefined;
          const money = storedCommonBillMoney(sourceStoredMoney, curr, targetCurrency);
          const extra: Record<string, unknown> = { flag, tags: tagIds, transfee: adjustment };
          if (curr) extra.curr = curr;
          let id: string;
          do id = createBillId(this.now()); while (billIds.has(id));
          billIds.add(id);
          bills.push({
            id,
            userid: account.uid,
            bookid: bookId,
            time: input.time ?? now,
            type: input.type === 0 && input.reimbursable ? 5 : input.type,
            money,
            remark: input.remark ?? "",
            status: 2,
            cateid: categoryId,
            assetid: assetId,
            fromid: "-1",
            targetid: "-1",
            createtime: now,
            updatetime: now,
            platform: 0,
            images: [],
            ...(Object.values(extra).some((value) => value !== 0 && (!Array.isArray(value) || value.length > 0)) ? { extra } : {}),
          });
        }
        const result = await this.client.syncBills(account, { bills: { changelist: bills } });
        await this.acceptSyncBillResult(account, result, bills.map(({ id }) => String(id)));
        await this.confirmWrite(() => this.syncUnlocked(account));
        const confirmed = await Promise.all(bills.map((bill) => this.store.getBill(account.id, String(bill.id))));
        if (confirmed.some((row) => !row)) throw writeConfirmationFailed("批量创建后同步未确认全部账单");
        const raws = confirmed.map((row) => cachedBillObject(row!));
        for (const [index, raw] of raws.entries()) {
          if (JSON.stringify(publicCurrencyConversion(raw)) !== JSON.stringify(publicCurrencyConversion(bills[index]!))) {
            throw writeConfirmationFailed("批量创建后同步未确认跨币种金额");
          }
          await this.updateCachedCommonBillAssets(account.id, undefined, raw);
        }
        return { bills: raws.map(publicBill) };
      });
    });
  }

  /** 一次提交一项或多项普通账单补丁，并逐项确认最终状态。 */
  async updateBills(
    accountId: number,
    updates: Array<{ billId: BillIdInput; patch: UpdateBillPatch }>,
  ): Promise<{ bills: Record<string, unknown>[] }> {
    if (updates.length === 0) throw new AppError("INVALID_UPDATES", "updates 不能为空");
    const ids = updates.map(({ billId }) => normalizeBillId(billId));
    if (new Set(ids).size !== ids.length) throw new AppError("INVALID_UPDATES", "updates 不能包含重复 billId");
    return this.withBillAccount(accountId, async (account) => {
      await this.syncUnlocked(account);
      const prepared: PreparedBillUpdate[] = [];
      for (const [index, { patch }] of updates.entries()) {
        const id = ids[index]!;
        const latest = await this.store.getBill(account.id, id);
        if (!latest) throw new AppError("BILL_NOT_FOUND", `第 ${index + 1} 个账单不存在`, 404);
        const raw = cachedBillObject(latest);
        const previousRaw = {
          ...raw,
          ...(raw.extra && typeof raw.extra === "object" && !Array.isArray(raw.extra)
            ? { extra: { ...raw.extra as Record<string, unknown> } }
            : {}),
        };
        requireOwnedBill(raw, account.uid);
        const currentType = Number(raw.type);
        if (![0, 1, 5].includes(currentType)) {
          throw new AppError("BILL_SCENARIO_MISMATCH", "update_bills 只允许修改普通收支或待报销支出");
        }
        const semanticType = currentType === 1 ? 1 : 0;
        if (semanticType === 1 && patch.reimbursable) throw new AppError("INVALID_REIMBURSABLE", "收入不能标记为待报销");
        if (semanticType === 1 && (patch.discount ?? 0) > 0) {
          throw new AppError("BILL_ADJUSTMENT_UNSUPPORTED", "普通支出只支持优惠，收入不支持手续费或优惠");
        }
        if (hasReimbursement(raw)) {
          const changesReimbursable = patch.reimbursable !== undefined && patch.reimbursable !== (currentType === 5);
          const changesAsset = patch.assetId !== undefined && normalizeAssetId(patch.assetId) !== String(raw.assetid ?? "-1");
          const changesBook = patch.bookId !== undefined && normalizeBookId(patch.bookId) !== String(raw.bookid);
          if (changesReimbursable || changesAsset || changesBook) {
            throw new AppError("REIMBURSED_BILL_FIELD_LOCKED", "已报销账单不能修改待报销状态、资产或账本");
          }
        }
        if (hasRefund(raw) && patch.reimbursable !== undefined && patch.reimbursable !== (currentType === 5)) {
          throw new AppError("REFUNDED_BILL_TYPE_LOCKED", "已有退款的账单不能切换普通支出和待报销状态");
        }
        const currentAdjustment = Number(billExtra(raw).transfee ?? 0);
        const currentCurrency = publicCurrencyConversion(raw);
        const currentInputMoney = currentCurrency
          ? Number(currentCurrency.sourceAmount)
          : inputBillMoney(raw.money, currentAdjustment);
        const inputMoney = patch.money ?? currentInputMoney;
        const adjustment = patch.money !== undefined || patch.discount !== undefined
          ? billAdjustment(inputMoney, Math.max(currentAdjustment, 0), patch.discount ?? Math.max(-currentAdjustment, 0))
          : undefined;
        if (adjustment !== undefined && (adjustment > 0 || (semanticType === 1 && adjustment !== 0))) {
          throw new AppError("BILL_ADJUSTMENT_UNSUPPORTED", "普通支出只支持优惠，收入不支持手续费或优惠");
        }
        let expectedStoredMoney = adjustment === undefined ? undefined : storedBillMoney(inputMoney, adjustment);
        const targetBookId = normalizeBookId(patch.bookId ?? latest.bookid);
        applyPatch(raw, patch, adjustment, expectedStoredMoney);
        const expectedFlag = Number(billExtra(raw).flag ?? 0);
        if (semanticType === 0 && patch.reimbursable !== undefined) raw.type = patch.reimbursable ? 5 : 0;
        raw.userid = account.uid;
        raw.updatetime = Math.floor(this.now() / 1000);
        raw.status = 2;
        for (const field of DISPLAY_FIELDS) delete raw[field];
        const tagIds = tagIdsFrom(raw);
        await this.validateWriteReferences(
          account,
          targetBookId,
          semanticType,
          normalizeCategoryId(raw.cateid as ReferenceIdInput),
          normalizeAssetId((raw.assetid ?? "-1") as ReferenceIdInput),
          tagIds,
        );
        let expectedCurrency: Record<string, unknown> | undefined;
        const currencyChanged = Boolean(
          patch.currencyConversion ||
          patch.money !== undefined ||
          patch.discount !== undefined ||
          (patch.assetId !== undefined && String(raw.assetid ?? "-1") !== String(latest.assetid)),
        );
        if (currencyChanged) {
          const targetCurrency = await this.assetCurrency(account, String(raw.assetid ?? "-1"));
          if (patch.currencyConversion && !patch.currencyConversion.sourceCurrency && !currentCurrency?.sourceCurrency) {
            throw new AppError("SOURCE_CURRENCY_REQUIRED", "普通账单的 currencyConversion 必须提供 sourceCurrency");
          }
          const sourceCurrency = patch.currencyConversion?.sourceCurrency ?? String(currentCurrency?.sourceCurrency ?? targetCurrency ?? "");
          expectedCurrency = currentCurrency && !patch.currencyConversion && String(raw.assetid ?? "-1") === String(latest.assetid)
            ? rescaleCurrencyExtra(
                currentCurrency,
                inputMoney,
                currentAdjustment,
                adjustment ?? currentAdjustment,
                false,
                patch.money !== undefined && inputMoney !== currentInputMoney,
                patch.discount !== undefined && adjustment !== currentAdjustment,
              )
            : sourceCurrency
              ? await this.buildCurrencyExtra(
                  account,
                  sourceCurrency,
                  inputMoney,
                  targetCurrency,
                  adjustment ?? currentAdjustment,
                  patch.currencyConversion,
                  false,
                )
              : undefined;
          const extra = billExtra(raw);
          if (expectedCurrency) extra.curr = expectedCurrency;
          else delete extra.curr;
          raw.extra = extra;
          expectedStoredMoney = storedCommonBillMoney(
            storedBillMoney(inputMoney, adjustment ?? currentAdjustment),
            expectedCurrency,
            targetCurrency,
          );
          raw.money = expectedStoredMoney;
        }
        prepared.push({ id, patch, raw, previousRaw, adjustment, expectedFlag, expectedStoredMoney, expectedCurrency, currencyChanged, tagIds });
      }
      const maxTagCount = Math.max(0, ...prepared.map(({ tagIds }) => tagIds.length));
      return this.withBusinessWrite(account, Array(maxTagCount).fill(""), async () => {
        const result = await this.client.syncBills(account, { bills: { changelist: prepared.map(({ raw }) => raw) } });
        await this.acceptSyncBillResult(account, result, prepared.map(({ id }) => id));
        await this.confirmWrite(() => this.syncUnlocked(account));
        const results: Record<string, unknown>[] = [];
        for (const item of prepared) {
          const confirmed = await this.store.getBill(account.id, item.id);
          if (!confirmed) throw writeConfirmationFailed("批量修改后同步未确认全部账单");
          const confirmedRaw = cachedBillObject(confirmed);
          if (!patchWasApplied(confirmedRaw, item.patch, item.adjustment, item.expectedFlag, item.expectedStoredMoney)) {
            throw writeConfirmationFailed("批量修改后同步未确认变更");
          }
          if (item.currencyChanged && JSON.stringify(publicCurrencyConversion(confirmedRaw)) !== JSON.stringify(currencyExtraToPublic(item.expectedCurrency))) {
            throw writeConfirmationFailed("批量修改后同步未确认跨币种金额");
          }
          await this.updateCachedCommonBillAssets(account.id, item.previousRaw, confirmedRaw);
          results.push(publicBill(confirmedRaw));
        }
        return { bills: results };
      });
    });
  }

  /** 一次删除一笔或多笔账单，关联范围必须逐项显式确认。 */
  async deleteBills(
    accountId: number,
    deletions: DeleteBillInput[],
  ): Promise<{ deleted: Array<{ billId: string; relatedBillIds: string[] }> }> {
    if (deletions.length === 0) throw new AppError("INVALID_DELETIONS", "deletions 不能为空");
    const ids = deletions.map(({ billId }) => normalizeBillId(billId));
    if (new Set(ids).size !== ids.length) throw new AppError("INVALID_DELETIONS", "deletions 不能包含重复 billId");
    return this.withBillAccount(accountId, async (account) => {
      await this.syncUnlocked(account);
      const expanded = new Set<string>();
      const deleted: Array<{ billId: string; relatedBillIds: string[] }> = [];
      for (const [index, id] of ids.entries()) {
        const row = await this.store.getBill(account.id, id);
        if (!row) throw new AppError("BILL_NOT_FOUND", `第 ${index + 1} 个账单不存在`, 404);
        const raw = cachedBillObject(row);
        requireOwnedBill(raw, account.uid);
        if (![0, 1, 2, 3, 5].includes(Number(raw.type))) {
          throw new AppError("BILL_SCENARIO_UNSUPPORTED", "delete_bills 不支持债务、借贷、分期、退款或报销关联类型");
        }
        const relatedBillIds = [...new Set([
          ...refundRelationshipMap(raw).keys(),
          ...reimbursementRelationshipMap(raw).keys(),
        ])];
        if (relatedBillIds.length > 0 && !deletions[index]!.cascadeRelatedBills) {
          throw new AppError(
            "RELATED_BILLS_EXIST",
            `账单 ${id} 存在 ${relatedBillIds.length} 条退款或报销关联账单，本次未执行删除，请先取得用户对删除源账单及全部关联账单的明确确认，再将该删除项的 cascadeRelatedBills 设为 true 重试`,
          );
        }
        if (relatedBillIds.length > 0 && ![0, 5].includes(Number(raw.type))) {
          throw new AppError("BILL_SCENARIO_UNSUPPORTED", "关联删除只支持普通支出或待报销支出源账单");
        }
        expanded.add(id);
        if (deletions[index]!.cascadeRelatedBills) for (const relatedId of relatedBillIds) expanded.add(relatedId);
        deleted.push({ billId: id, relatedBillIds: deletions[index]!.cascadeRelatedBills ? relatedBillIds : [] });
      }
      return this.withBusinessWrite(account, [], async () => {
        const expandedIds = [...expanded];
        const result = await this.client.syncBills(account, { bills: { dellist: expandedIds } });
        await this.acceptSyncBillResult(account, result, expandedIds);
        await this.confirmWrite(() => this.syncUnlocked(account));
        const remaining = await Promise.all([...expanded].map((candidate) =>
          this.store.getBill(account.id, candidate)
        ));
        if (remaining.some(Boolean)) throw writeConfirmationFailed("批量删除后同步仍发现账单");
        await this.store.invalidateCatalogCache(account.id, "assets", "");
        return { deleted };
      });
    });
  }

  /** 基于缓存中的普通支出创建退款，并保存钱迹返回的完整关联账单组。 */
  async createRefund(accountId: number, input: CreateRefundInput): Promise<Record<string, unknown>> {
    return this.withBillAccount(accountId, async (account) => {
      const sourceId = normalizeBillId(input.sourceBillId);
      const tagIds = input.tagIds ?? [];
      requirePositiveMoney(input.money, "退款金额");
      await this.syncUnlocked(account);
      const sourceRow = await this.store.getBill(account.id, sourceId);
      if (!sourceRow) throw new AppError("BILL_NOT_FOUND", "退款源账单不存在", 404);
      const before = cachedBillObject(sourceRow);
      requireOwnedBill(before, account.uid);
      const assetId = input.assetId === undefined
        ? normalizeAssetId(String(before.assetid ?? "-1"))
        : normalizeAssetId(input.assetId);
      const previousRefundIds = new Set(refundRelationshipMap(before).keys());

      return this.withBusinessWrite(account, tagIds, async () => {
        validateRefundSource(before, true);
        await this.validateAssetAndTags(account, assetId, tagIds);
        const payload = refundPayload(
          input,
          assetId,
          Math.max(Math.floor(this.now() / 1000), Number(before.time) + 1),
        );
        const targetCurrency = await this.assetCurrency(account, assetId);
        const sourceCurrency = await this.billSourceCurrency(account, before);
        if (input.currencyConversion && !sourceCurrency) {
          throw new AppError("SOURCE_CURRENCY_UNAVAILABLE", "无法从退款源账单取得来源币种");
        }
        const curr = sourceCurrency
          ? await this.buildCurrencyExtra(account, sourceCurrency, input.money, targetCurrency, 0, input.currencyConversion, false)
          : undefined;
        if (curr) payload.currency = JSON.stringify(curr);
        const expected: CreateRefundInput = {
          sourceBillId: sourceId,
          money: input.money,
          time: Number(payload.time),
          assetId,
          remark: input.remark ?? "",
          tagIds,
        };
        const returned = await this.client.refundBill(account, sourceId, payload);
        await this.confirmWrite(() => this.saveConfirmedBillsAndSync(account, returned));
        const confirmedSource = await this.store.getBill(account.id, sourceId);
        if (!confirmedSource) throw writeConfirmationFailed("退款后同步未确认源账单");
        const relationships = await this.confirmWrite(() => refundRelationshipMap(cachedBillObject(confirmedSource)));
        const candidates = await Promise.all([...relationships.keys()]
          .filter((id) => !previousRefundIds.has(id))
          .map(async (id) => ({ id, row: await this.store.getBill(account.id, id) })));
        const matches = candidates.filter(({ id, row }) =>
          relationships.get(id) === input.money &&
          row !== undefined &&
          refundPatchApplied(cachedBillObject(row), expected)
        );
        const confirmedRefund = matches[0]?.row;
        if (matches.length !== 1 || !confirmedRefund) {
          throw writeConfirmationFailed("退款后同步未确认唯一的退款完整指纹及关联关系");
        }
        const confirmedRaw = cachedBillObject(confirmedRefund);
        if (JSON.stringify(publicCurrencyConversion(confirmedRaw)) !== JSON.stringify(currencyExtraToPublic(curr))) {
          throw writeConfirmationFailed("退款后同步未确认跨币种金额");
        }
        return publicBill(confirmedRaw);
      });
    });
  }

  /** 根据本地缓存推导源账单关系并更新一条退款。 */
  async updateRefund(
    accountId: number,
    refundBillId: BillIdInput,
    patch: UpdateRefundPatch,
  ): Promise<Record<string, unknown>> {
    return this.withBillAccount(accountId, async (account) => {
      const refundId = normalizeBillId(refundBillId);
      await this.syncUnlocked(account);
      const refundRow = await this.store.getBill(account.id, refundId);
      if (!refundRow) throw new AppError("BILL_NOT_FOUND", "退款账单不存在", 404);
      const refund = cachedBillObject(refundRow);
      requireOwnedBill(refund, account.uid);
      if (Number(refund.type) !== 20) throw new AppError("BILL_SCENARIO_MISMATCH", "update_refund 只允许修改退款账单");
      const sourceId = relationshipSourceId(billExtra(refund).refundsid, "退款");
      const sourceRow = await this.store.getBill(account.id, sourceId);
      if (!sourceRow) throw new AppError("BILL_NOT_FOUND", "退款源账单不存在", 404);
      const source = cachedBillObject(sourceRow);
      requireOwnedBill(source, account.uid);
      const money = patch.money ?? Number(refund.money);
      const assetId = patch.assetId === undefined
        ? normalizeAssetId(String(refund.assetid ?? "-1"))
        : normalizeAssetId(patch.assetId);
      const tagIds = patch.tagIds ?? tagIdsFrom(refund);
      requirePositiveMoney(money, "退款金额");

      return this.withBusinessWrite(account, tagIds, async () => {
        validateRefundSource(source, false);
        await this.validateAssetAndTags(account, assetId, tagIds);
        const input: CreateRefundInput = {
          sourceBillId: sourceId,
          money,
          time: patch.time ?? Number(refund.time),
          assetId,
          remark: patch.remark ?? String(refund.remark ?? ""),
          tagIds,
        };
        const payload: Record<string, unknown> = {
          billid: refundId,
          ...refundPayload(input, assetId, Math.floor(this.now() / 1000)),
        };
        const currencyChanged = Boolean(
          patch.currencyConversion ||
          (patch.money !== undefined && money !== Number(refund.money)) ||
          (patch.assetId !== undefined && assetId !== String(refund.assetid ?? "-1")),
        );
        let expectedCurrency: Record<string, unknown> | undefined;
        if (currencyChanged) {
          const curr = await this.buildCurrencyExtra(
            account,
            await this.billSourceCurrency(account, source),
            money,
            await this.assetCurrency(account, assetId),
            0,
            patch.currencyConversion,
            false,
          );
          if (curr) payload.currency = JSON.stringify(curr);
          expectedCurrency = currencyExtraToPublic(curr);
        } else {
          const curr = currencyExtra(refund);
          if (curr) payload.currency = JSON.stringify(curr);
          expectedCurrency = publicCurrencyConversion(refund);
        }
        const returned = await this.client.refundBill(account, sourceId, payload);
        await this.confirmWrite(() => this.saveConfirmedBillsAndSync(account, returned));
        const confirmed = await this.store.getBill(account.id, refundId);
        const confirmedRaw = confirmed && cachedBillObject(confirmed);
        if (!confirmedRaw || !refundPatchApplied(confirmedRaw, input)) {
          throw writeConfirmationFailed("退款修改后同步未确认变更及关联关系");
        }
        if (JSON.stringify(publicCurrencyConversion(confirmedRaw)) !== JSON.stringify(expectedCurrency)) {
          throw writeConfirmationFailed("退款修改后同步未确认跨币种金额");
        }
        return publicBill(confirmedRaw);
      });
    });
  }

  /** 删除一条退款子账单，并确认源账单中的关联关系已移除。 */
  async deleteRefund(
    accountId: number,
    refundBillId: BillIdInput,
  ): Promise<{ deleted: true; refundBillId: string }> {
    const refundId = await this.deleteRelatedBill(accountId, refundBillId, "refund");
    return { deleted: true, refundBillId: refundId };
  }

  /** 删除一条报销入账子账单，并确认同源的其他报销关系保持不变。 */
  async deleteReimbursement(
    accountId: number,
    reimbursementBillId: BillIdInput,
  ): Promise<{ deleted: true; reimbursementBillId: string }> {
    const reimbursementId = await this.deleteRelatedBill(accountId, reimbursementBillId, "reimbursement");
    return { deleted: true, reimbursementBillId: reimbursementId };
  }

  /** 删除单条退款或报销子账单，并确认对应源关系已移除。 */
  private async deleteRelatedBill(
    accountId: number,
    relatedBillId: BillIdInput,
    relation: "refund" | "reimbursement",
  ): Promise<string> {
    return this.withBillAccount(accountId, async (account) => {
      const relatedId = normalizeBillId(relatedBillId);
      const label = relation === "refund" ? "退款" : "报销";
      const expectedType = relation === "refund" ? 20 : 21;
      await this.syncUnlocked(account);
      const row = await this.store.getBill(account.id, relatedId);
      if (!row) throw new AppError("BILL_NOT_FOUND", `${label}账单不存在`, 404);
      const raw = cachedBillObject(row);
      requireOwnedBill(raw, account.uid);
      if (Number(raw.type) !== expectedType) {
        throw new AppError("BILL_SCENARIO_MISMATCH", `${relation === "refund" ? "delete_refund" : "delete_reimbursement"} 只允许删除${label}账单`);
      }
      const sourceId = relationshipSourceId(
        billExtra(raw)[relation === "refund" ? "refundsid" : "bxsid"],
        label,
      );
      const sourceRow = await this.store.getBill(account.id, sourceId);
      if (!sourceRow) throw new AppError("BILL_NOT_FOUND", `${label}源账单不存在`, 404);
      const sourceRaw = cachedBillObject(sourceRow);
      requireOwnedBill(sourceRaw, account.uid);
      const previousRelationships = relation === "refund"
        ? refundRelationshipMap(sourceRaw)
        : reimbursementRelationshipMap(sourceRaw);
      const expectedRelationships = new Map(previousRelationships);
      expectedRelationships.delete(relatedId);
      return this.withBusinessWrite(account, [], async () => {
        const result = await this.client.syncBills(account, { bills: { dellist: [relatedId] } });
        await this.acceptSyncBillResult(account, result, [relatedId]);
        await this.confirmWrite(() => this.syncUnlocked(account));
        const [source, remainingRelated] = await Promise.all([
          this.store.getBill(account.id, sourceId),
          this.store.getBill(account.id, relatedId),
        ]);
        const sourceRelationships = source && await this.confirmWrite(() => relation === "refund"
          ? refundRelationshipMap(cachedBillObject(source))
          : reimbursementRelationshipMap(cachedBillObject(source)));
        if (
          remainingRelated || !sourceRelationships ||
          sourceRelationships.size !== expectedRelationships.size ||
          [...expectedRelationships].some(([id, money]) => sourceRelationships.get(id) !== money)
        ) {
          throw writeConfirmationFailed(`删除${label}后同步未确认源账单及其他关联保持不变`);
        }
        await this.store.invalidateCatalogCache(account.id, "assets", "");
        return relatedId;
      });
    });
  }

  /** 将一条或多条 type 5 源账单合并为一次报销请求。 */
  async reimburseBills(
    accountId: number,
    input: ReimburseBillsInput,
  ): Promise<{ bills: Record<string, unknown>[] }> {
    return this.withBillAccount(accountId, async (account) => {
      if (input.sourceBillIds.length === 0) throw new AppError("INVALID_SOURCE_BILLS", "sourceBillIds 不能为空");
      const ids = input.sourceBillIds.map(normalizeBillId);
      if (new Set(ids).size !== ids.length) throw new AppError("INVALID_SOURCE_BILLS", "sourceBillIds 不能重复");
      const total = input.money;
      requirePositiveMoney(total, "报销总金额");
      const assetId = input.assetId === undefined ? "-1" : normalizeAssetId(input.assetId);
      const tagIds = input.tagIds ?? [];
      const loadSources = async () => {
        await this.syncUnlocked(account);
        const sources = new Map<string, { raw: Record<string, unknown>; related: Set<string>; total: number }>();
        for (const [index, id] of ids.entries()) {
          const row = await this.store.getBill(account.id, id);
          if (!row) throw new AppError("BILL_NOT_FOUND", `第 ${index + 1} 个报销源账单不存在`, 404);
          const raw = cachedBillObject(row);
          if (Number(raw.type) !== 5) throw new AppError("BILL_SCENARIO_MISMATCH", "reimburse_bills 只接受待报销 type 5 源账单");
          requireOwnedBill(raw, account.uid, true);
          const map = reimbursementRelationshipMap(raw);
          sources.set(id, { raw, related: new Set(map.keys()), total: relationshipTotal(map) });
        }
        return sources;
      };
      let before = await loadSources();
      const sourceCurrencies = new Set(await Promise.all([...before.values()].map(async ({ raw }) =>
        this.billSourceCurrency(account, raw)
      )));
      if (sourceCurrencies.size !== 1) {
        throw new AppError("REIMBURSEMENT_CURRENCY_MISMATCH", "同一批报销的源账单必须使用相同来源币种");
      }
      if (input.currencyConversion && ![...sourceCurrencies][0]) {
        throw new AppError("SOURCE_CURRENCY_UNAVAILABLE", "无法从报销源账单取得来源币种");
      }

      return this.withBusinessWrite(account, tagIds, async () => {
        await this.validateAssetAndTags(account, assetId, tagIds);
        const targetCurrency = await this.assetCurrency(account, assetId);
        const sourceCurrency = [...sourceCurrencies][0]!;
        const batchCurrency = sourceCurrency
          ? await this.buildCurrencyExtra(account, sourceCurrency, total, targetCurrency, 0, input.currencyConversion, false)
          : undefined;
        const prepare = (sources: typeof before) => {
          const orderedIds = [...ids].sort((left, right) => {
            const leftTime = Number(sources.get(left)!.raw.time);
            const rightTime = Number(sources.get(right)!.raw.time);
            return leftTime - rightTime || left.length - right.length || left.localeCompare(right);
          });
          const amounts = new Map<string, number>();
          let remaining = total;
          for (const [index, id] of orderedIds.entries()) {
            const source = sources.get(id)!;
            const sourceConversion = publicCurrencyConversion(source.raw);
            const sourceMoney = sourceConversion
              ? Number(sourceConversion.sourceAmount)
              : Number(source.raw.money);
            if (!Number.isFinite(sourceMoney) || sourceMoney < 0) {
              throw new AppError("QIANJI_RESPONSE_INVALID", "钱迹报销源账单金额无效", 502);
            }
            const available = Math.max(0, decimalSubtract(
              decimalSubtract(sourceMoney, relationshipTotal(refundRelationshipMap(source.raw))),
              source.total,
            ));
            const money = index === orderedIds.length - 1 ? remaining : Math.min(available, remaining);
            amounts.set(id, money);
            remaining = decimalSubtract(remaining, money);
          }

          const expectedCurrencies = new Map<string, Record<string, unknown> | undefined>();
          const allocations: Record<string, { money: number } | { curr: Record<string, unknown> }> = {};
          const baseRate = batchCurrency ? decimalDivide(Number(batchCurrency.bv), total, 10) : 0;
          const targetRate = batchCurrency?.ts ? decimalDivide(Number(batchCurrency.tv), total, 10) : 0;
          let remainingBase = batchCurrency ? Number(batchCurrency.bv) : 0;
          let remainingTarget = batchCurrency?.ts ? Number(batchCurrency.tv) : 0;
          for (const [index, id] of orderedIds.entries()) {
            const money = amounts.get(id)!;
            let curr: Record<string, unknown> | undefined;
            if (batchCurrency) {
              const last = index === orderedIds.length - 1;
              const base = last ? remainingBase : binaryRound(decimalMultiply(money, baseRate), 2);
              const target = last ? remainingTarget : binaryRound(decimalMultiply(money, targetRate), 2);
              if (base < 0 || target < 0) {
                throw new AppError("CURRENCY_DISTRIBUTION_INVALID", "跨币种报销换算余量无效，请调整整批目标或本位金额");
              }
              remainingBase = decimalSubtract(remainingBase, base);
              remainingTarget = decimalSubtract(remainingTarget, target);
              curr = {
                ...batchCurrency,
                sv: money,
                bv: base,
                ...(batchCurrency.ts ? { tv: target } : {}),
              };
            }
            expectedCurrencies.set(id, currencyExtraToPublic(curr));
            allocations[id] = curr ? { curr } : { money };
          }
          return {
            amounts,
            expectedCurrencies,
            request: {
              allocations,
              assetId,
              time: input.time ?? Math.floor(this.now() / 1000),
              remark: input.remark,
              tagIds,
            },
          };
        };
        let prepared = prepare(before);
        let returned: Awaited<ReturnType<QianjiClient["reimburseBills"]>>;
        try {
          returned = await this.client.reimburseBills(account, prepared.request);
        } catch (error) {
          if (!(error instanceof AppError) || error.code !== "QIANJI_REIMBURSEMENT_UPGRADE_REQUIRED") throw error;
          if (!input.confirmReimbursementUpgrade) {
            throw new AppError(
              "QIANJI_REIMBURSEMENT_UPGRADE_REQUIRED",
              "钱迹账号需要迁移到新版报销，迁移后旧版本将不能继续使用报销，请先说明影响并取得用户明确同意，再将 confirmReimbursementUpgrade 设为 true 重试",
              409,
            );
          }
          await this.client.upgradeReimbursement(account);
          try {
            before = await loadSources();
            prepared = prepare(before);
            returned = await this.client.reimburseBills(account, prepared.request);
          } catch (retryError) {
            const cause = safeError(retryError);
            throw new AppError(
              "REIMBURSEMENT_UPGRADED_BUT_FAILED",
              `新版报销迁移已完成，本次报销结果未确认，先核对回执或实际账目，请勿再次迁移。${cause.message}`,
              cause.httpStatus,
            );
          }
        }
        await this.confirmWrite(() => this.saveConfirmedBillsAndSync(account, returned.bills));
        const affected = new Set(ids);
        for (const id of ids) {
          const row = await this.store.getBill(account.id, id);
          if (!row) throw writeConfirmationFailed("报销后同步未确认源账单");
          const current = reimbursementRelationshipMap(cachedBillObject(row));
          const previous = before.get(id)!;
          const expectedAmount = prepared.amounts.get(id)!;
          if (decimalSubtract(decimalSubtract(relationshipTotal(current), previous.total), expectedAmount) !== 0) {
            throw writeConfirmationFailed("报销后同步未确认金额及关联关系");
          }
          const newRelated = [...current.keys()].filter((relatedId) => !previous.related.has(relatedId));
          if (newRelated.length > 1 || (expectedAmount > 0 && newRelated.length !== 1)) {
            throw writeConfirmationFailed("报销后同步未确认唯一的关联账单");
          }
          for (const relatedId of newRelated) affected.add(relatedId);
          if (newRelated.length === 1) {
            const expectedCurrency = prepared.expectedCurrencies.get(id);
            const relatedRow = await this.store.getBill(account.id, newRelated[0]!);
            if (!relatedRow || JSON.stringify(publicCurrencyConversion(cachedBillObject(relatedRow))) !== JSON.stringify(expectedCurrency)) {
              throw writeConfirmationFailed("报销后同步未确认跨币种金额");
            }
          }
        }
        const bills = await Promise.all([...affected].map((id) => this.store.getBill(account.id, id)));
        if (bills.some((row) => !row)) throw writeConfirmationFailed("报销后同步缺少关联账单");
        return { bills: bills.map((row) => publicBill(cachedBillObject(row!))) };
      });
    });
  }

  /** 使用源账单 ID 取消报销，并确认所有报销子账单均已删除。 */
  async cancelReimbursements(
    accountId: number,
    sourceBillIds: BillIdInput[],
  ): Promise<{ cancelled: true; sourceBillIds: string[] }> {
    return this.withBillAccount(accountId, async (account) => {
      if (sourceBillIds.length === 0) throw new AppError("INVALID_SOURCE_BILLS", "sourceBillIds 不能为空");
      const ids = sourceBillIds.map(normalizeBillId);
      if (new Set(ids).size !== ids.length) throw new AppError("INVALID_SOURCE_BILLS", "sourceBillIds 不能重复");
      await this.syncUnlocked(account);
      const children = new Set<string>();
      for (const id of ids) {
        const row = await this.store.getBill(account.id, id);
        if (!row) throw new AppError("BILL_NOT_FOUND", "报销源账单不存在", 404);
        const raw = cachedBillObject(row);
        if (Number(raw.type) !== 5) throw new AppError("BILL_SCENARIO_MISMATCH", "取消报销必须传入 type 5 源账单 ID");
        requireOwnedBill(raw, account.uid, true);
        const related = [...reimbursementRelationshipMap(raw).keys()];
        if (related.length === 0) throw new AppError("REIMBURSEMENT_NOT_FOUND", "源账单没有可取消的报销关系");
        for (const child of related) children.add(child);
      }
      return this.withBusinessWrite(account, [], async () => {
        await this.client.cancelReimbursement(account, ids);
        await this.confirmWrite(() => this.syncUnlocked(account));
        for (const id of ids) {
          const row = await this.store.getBill(account.id, id);
          if (!row || reimbursementRelationshipMap(cachedBillObject(row)).size > 0) {
            throw writeConfirmationFailed("取消报销后同步仍发现源账单关联");
          }
        }
        const remainingChildren = await Promise.all([...children].map((id) => this.store.getBill(account.id, id)));
        if (remainingChildren.some(Boolean)) {
          throw writeConfirmationFailed("取消报销后同步仍发现报销子账单");
        }
        await this.store.invalidateCatalogCache(account.id, "assets", "");
        return { cancelled: true, sourceBillIds: ids };
      });
    });
  }

  /** 使用共用上游结构创建转账或信用卡还款。 */
  async createTransfer(
    accountId: number,
    input: CreateTransferInput,
  ): Promise<Record<string, unknown>> {
    return this.withBillAccount(accountId, async (account) => {
      const bookId = normalizeBookId(input.bookId ?? GLOBAL_SYNC_BOOK_ID);
      const fromAssetId = normalizeRequiredAssetId(input.fromAssetId);
      const targetAssetId = normalizeRequiredAssetId(input.targetAssetId);
      const tagIds = input.tagIds ?? [];
      const adjustment = billAdjustment(input.money, input.fee ?? 0, input.discount ?? 0);
      const money = storedBillMoney(input.money, adjustment);
      const flag = resolveBillFlag(0, input);
      const type = input.creditRepayment ? 3 : 2;
      return this.withBusinessWrite(account, tagIds, async () => {
        const { from, target } = await this.validateTransferReferences(
          account,
          bookId,
          fromAssetId,
          targetAssetId,
          tagIds,
          type === 3,
        );
        const now = Math.floor(this.now() / 1000);
        const extra: Record<string, unknown> = { transfee: adjustment };
        if (input.tagIds !== undefined) extra.tags = tagIds;
        if (flag !== 0) extra.flag = flag;
        const curr = await this.buildCurrencyExtra(
          account,
          await this.resolvedAssetCurrency(account, from),
          input.money,
          await this.resolvedAssetCurrency(account, target),
          adjustment,
          input.currencyConversion,
          true,
        );
        if (curr) extra.curr = curr;
        const raw = {
          id: createBillId(this.now()),
          userid: account.uid,
          bookid: bookId,
          time: input.time ?? now,
          type,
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
          createtime: now,
          updatetime: now,
          platform: 0,
          images: [],
          extra,
        };
        const result = await this.client.syncBills(account, { bills: { changelist: [raw] } });
        await this.acceptSyncBillResult(account, result, [raw.id]);
        await this.confirmWrite(() => this.syncUnlocked(account));
        const confirmed = await this.store.getBill(account.id, raw.id);
        if (!confirmed) throw writeConfirmationFailed("转账或还款创建后同步未确认账单");
        const confirmedRaw = cachedBillObject(confirmed);
        if (JSON.stringify(publicCurrencyConversion(confirmedRaw)) !== JSON.stringify(currencyExtraToPublic(curr))) {
          throw writeConfirmationFailed("转账或还款创建后同步未确认跨币种金额");
        }
        await this.store.invalidateCatalogCache(account.id, "assets", "");
        return publicBill(confirmedRaw);
      });
    });
  }

  /** 更新转账或信用卡还款，除非显式指定，否则保持原业务场景。 */
  async updateTransfer(
    accountId: number,
    billId: BillIdInput,
    patch: UpdateTransferPatch,
  ): Promise<Record<string, unknown>> {
    return this.withBillAccount(accountId, async (account) => {
      const id = normalizeBillId(billId);
      await this.syncUnlocked(account);
      const row = await this.store.getBill(account.id, id);
      if (!row) throw new AppError("BILL_NOT_FOUND", "转账或还款账单不存在", 404);
      const raw = cachedBillObject(row);
      requireOwnedBill(raw, account.uid);
      const currentType = Number(raw.type);
      if (![2, 3].includes(currentType)) {
        throw new AppError("BILL_SCENARIO_MISMATCH", "update_transfer 只允许修改转账或信用卡还款");
      }
      const previousFromAssetId = String(raw.fromid);
      const previousTargetAssetId = String(raw.targetid);
      const creditRepayment = patch.creditRepayment ?? (currentType === 3);
      const type: 2 | 3 = creditRepayment ? 3 : 2;
      const extra = billExtra(raw);
      const changesFlag = patch.excludeFromIncomeExpense !== undefined || patch.excludeFromBudget !== undefined;
      const currentAdjustment = Number(extra.transfee ?? 0);
      const currentInputMoney = inputBillMoney(raw.money, currentAdjustment);
      const currentCurrency = publicCurrencyConversion(raw);
      const inputMoney = patch.money ?? currentInputMoney;
      // 钱迹用同一有符号字段表示优惠或手续费，修改其中一个时必须清除另一个。
      const adjustment = patch.money !== undefined || patch.fee !== undefined || patch.discount !== undefined
        ? billAdjustment(
            inputMoney,
            patch.fee ?? (patch.discount !== undefined ? 0 : Math.max(currentAdjustment, 0)),
            patch.discount ?? (patch.fee !== undefined ? 0 : Math.max(-currentAdjustment, 0)),
          )
        : currentAdjustment;
      const money = storedBillMoney(inputMoney, adjustment);
      const fromAssetId = normalizeRequiredAssetId(patch.fromAssetId ?? String(raw.fromid));
      const targetAssetId = normalizeRequiredAssetId(patch.targetAssetId ?? String(raw.targetid));
      const bookId = normalizeBookId(patch.bookId ?? row.bookid);
      if (patch.bookId !== undefined) raw.bookid = bookId;
      if (patch.time !== undefined) raw.time = patch.time;
      raw.type = type;
      raw.money = money;
      raw.fromid = fromAssetId;
      raw.targetid = targetAssetId;
      raw.cateid = "-1";
      raw.assetid = "-1";
      raw.userid = account.uid;
      if (patch.remark !== undefined) raw.remark = patch.remark;
      extra.transfee = adjustment;
      if (patch.tagIds !== undefined) extra.tags = patch.tagIds;
      if (changesFlag) extra.flag = resolveBillFlag(extra.flag, patch);
      const expectedFlag = Number(extra.flag ?? 0);
      raw.extra = extra;
      raw.updatetime = Math.floor(this.now() / 1000);
      raw.status = 2;
      for (const field of DISPLAY_FIELDS) delete raw[field];
      const tagIds = tagIdsFrom(raw);
      return this.withBusinessWrite(account, tagIds, async () => {
        const { from, target } = await this.validateTransferReferences(
          account,
          bookId,
          fromAssetId,
          targetAssetId,
          tagIds,
          type === 3,
        );
        raw.fromact = String(from.name ?? "");
        raw.targetact = String(target.name ?? "");
        raw.descinfo = `${String(from.name ?? "")}->${String(target.name ?? "")}`;
        const currencyChanged = Boolean(
          patch.currencyConversion ||
          (patch.money !== undefined && inputMoney !== currentInputMoney) ||
          ((patch.fee !== undefined || patch.discount !== undefined) && adjustment !== currentAdjustment) ||
          (patch.fromAssetId !== undefined && fromAssetId !== previousFromAssetId) ||
          (patch.targetAssetId !== undefined && targetAssetId !== previousTargetAssetId),
        );
        const nextCurrencyExtra = currencyChanged
          ? currentCurrency && !patch.currencyConversion &&
              fromAssetId === previousFromAssetId && targetAssetId === previousTargetAssetId
            ? rescaleCurrencyExtra(
                currentCurrency,
                inputMoney,
                currentAdjustment,
                adjustment,
                true,
                patch.money !== undefined && inputMoney !== currentInputMoney,
                (patch.fee !== undefined || patch.discount !== undefined) && adjustment !== currentAdjustment,
              )
            : await this.buildCurrencyExtra(
                account,
                await this.resolvedAssetCurrency(account, from),
                inputMoney,
                await this.resolvedAssetCurrency(account, target),
                adjustment,
                patch.currencyConversion,
                true,
              )
          : undefined;
        if (currencyChanged) {
          if (nextCurrencyExtra) extra.curr = nextCurrencyExtra;
          else delete extra.curr;
        }
        raw.extra = extra;
        const expectedCurrency = currencyChanged
          ? currencyExtraToPublic(nextCurrencyExtra)
          : publicCurrencyConversion(raw);
        const result = await this.client.syncBills(account, { bills: { changelist: [raw] } });
        await this.acceptSyncBillResult(account, result, [id]);
        await this.confirmWrite(() => this.syncUnlocked(account));
        const confirmed = await this.store.getBill(account.id, id);
        const confirmedRaw = confirmed && cachedBillObject(confirmed);
        if (
          !confirmedRaw || !transferPatchApplied(
            confirmedRaw,
            patch,
            money,
            adjustment,
            fromAssetId,
            targetAssetId,
            type,
            expectedFlag,
          )
        ) throw writeConfirmationFailed("转账或还款修改后同步未确认变更");
        if (JSON.stringify(publicCurrencyConversion(confirmedRaw)) !== JSON.stringify(expectedCurrency)) {
          throw writeConfirmationFailed("转账或还款修改后同步未确认跨币种金额");
        }
        await this.store.invalidateCatalogCache(account.id, "assets", "");
        return publicBill(confirmedRaw);
      });
    });
  }

  /** Restore a category through the supported batch patch, preserving the special bill ID. */
  async restoreBillCategory(accountId: number, input: { billId: string; categoryId: string; expectedCategoryId: string | null; asOrdinaryExpense?: boolean }): Promise<Record<string, unknown>> {
    if (!this.recoveryRoot) throw new AppError("RECOVERY_DISABLED", "本机尚未启用恢复", 403);
    return this.withBillAccount(accountId, async (account) => {
      const id = normalizeBillId(input.billId), categoryId = normalizeCategoryId(input.categoryId);
      await this.syncUnlocked(account);
      const row = await this.store.getBill(account.id, id);
      if (!row) throw new AppError("BILL_NOT_FOUND", "账单不存在", 404);
      const raw = cachedBillObject(row), before = publicBill(raw);
      requireOwnedBill(raw, account.uid, true);
      refundRelationshipMap(raw);
      if (![0, 1, 5, 10, 11].includes(Number(raw.type)) || before.categoryId !== input.expectedCategoryId) {
        throw new AppError("RECOVERY_CATEGORY_CONFLICT", "类型或预期当前分类不符", 409);
      }
      if (before.categoryId === categoryId && !input.asOrdinaryExpense) return before;
      if ([10, 11].includes(Number(raw.type)) && !input.asOrdinaryExpense) {
        throw new AppError("RECOVERY_INTEREST_CONSENT_REQUIRED", "旧利息分类需明确允许兼容的普通支出请求方式，不能用通用更新清空分类", 409);
      }
      await this.validateWriteReferences(account, String(raw.bookid), [1, 11].includes(Number(raw.type)) ? 1 : 0,
        categoryId, normalizeAssetId((raw.assetid ?? "-1") as string), tagIdsFrom(raw));
      if (input.asOrdinaryExpense && Number(raw.type) !== 10) throw new AppError("RECOVERY_SCENARIO_INVALID", "仅可将已明确获准的旧利息支出改为普通支出");
      const expected = input.asOrdinaryExpense ? { ...before, type: 0, categoryId, fromId: null, targetId: null, discount: 0 }
        : { ...before, categoryId };
      return this.withBusinessWrite(account, tagIdsFrom(raw), async () => {
        if (Number(raw.type) === 10 || Number(raw.type) === 11) {
          const changed = { ...raw, cateid: categoryId, status: 2, updatetime: Math.floor(this.now() / 1000),
            type: input.asOrdinaryExpense ? 0 : raw.type,
            fromid: input.asOrdinaryExpense ? "-1" : raw.fromid ?? "-1", targetid: raw.targetid ?? "-1", images: raw.images ?? [] };
          for (const field of DISPLAY_FIELDS) delete (changed as Record<string, unknown>)[field];
          const result = await this.client.syncBills(account, { bills: { changelist: [changed] } });
          await this.acceptSyncBillResult(account, result, [id]);
        } else {
          await this.client.modifyBillCategory(account, id, categoryId);
        }
        await this.confirmWrite(() => this.syncUnlocked(account));
        const confirmed = await this.store.getBill(account.id, id);
        const actual = confirmed && publicBill(cachedBillObject(confirmed));
        const originalTypeRestored = input.asOrdinaryExpense && actual
          && recoveryFingerprint(actual) === recoveryFingerprint({ ...before, categoryId });
        if (!actual || (!originalTypeRestored && recoveryFingerprint(actual) !== recoveryFingerprint(expected))) {
          throw writeConfirmationFailed("原分类恢复后未完全确认，请刷新核对，不得重试");
        }
        return actual;
      });
    });
  }

  /** Repair the funding account on a debt asset; the opening bill is generated by the server. */
  async recoverDebtWallet(accountId: number, input: { billId: string; oldAssetId: string; newAssetId: string; currency: string; dryRun?: boolean }): Promise<{ dryRun: boolean; bill: Record<string, unknown> }> {
    if (!this.recoveryRoot) throw new AppError("RECOVERY_DISABLED", "本机尚未启用恢复", 403);
    return this.withBillAccount(accountId, async (account) => {
      const id = normalizeBillId(input.billId), oldId = normalizeRequiredAssetId(input.oldAssetId), newId = normalizeRequiredAssetId(input.newAssetId);
      await this.syncUnlocked(account);
      const row = await this.store.getBill(account.id, id);
      if (!row) throw new AppError("BILL_NOT_FOUND", "原借贷账单不存在", 404);
      const raw = cachedBillObject(row);
      requireOwnedBill(raw, account.uid, true);
      if (![6, 7].includes(Number(raw.type)) || ![raw.fromid, raw.targetid].some((value) => [oldId, newId].includes(String(value)))) {
        throw new AppError("RECOVERY_SCENARIO_INVALID", "不符合借贷起始记录恢复条件");
      }
      const assets = await this.loadAssets(account, { forceRefresh: true, allowStale: false });
      const target = assets.find((asset) => String(asset.id) === newId && Number(asset.status) === 0);
      if (assets.some((asset) => String(asset.id) === oldId) || !target || await this.resolvedAssetCurrency(account, target) !== input.currency) {
        throw new AppError("RECOVERY_ASSET_INVALID", "新旧钱包状态或币种不符");
      }
      const direction = Number(raw.type) === 6 ? 51 : 52;
      const candidates = (await Promise.all(([0, 1] as const).map((status) => this.client.listDebtAccounts(account, direction, status)))).flat();
      const debt = candidates.find((value) => String(value.id) === String(raw.assetid));
      const loan = debt?.loan as Record<string, unknown> | undefined;
      if (!debt || !loan || publicUserId(debt.userid) !== account.uid || await this.resolvedAssetCurrency(account, debt) !== input.currency
        || !["0", oldId, newId].includes(String(loan.accountId))) throw new AppError("RECOVERY_DEBT_CONFLICT", "借贷资料或原资金账户不符");
      const expected = publicBill(remapBillAsset(raw, oldId, newId));
      if (input.dryRun !== false) return { dryRun: true, bill: expected };
      if (String(loan.accountId) === newId && recoveryFingerprint(publicBill(raw)) === recoveryFingerprint(expected)) {
        return { dryRun: false, bill: expected };
      }
      return this.withBusinessWrite(account, [], async () => {
        saveRecoveryRecord(this.recoveryRoot!, account.uid, id, { bill: raw, debt, newAssetId: newId, at: this.now() });
        if (recoveryFingerprint(publicBill(raw)) !== recoveryFingerprint(expected)) {
          const opening = { ...remapBillAsset(raw, oldId, newId), status: 2, updatetime: Math.floor(this.now() / 1000) };
          for (const field of DISPLAY_FIELDS) delete (opening as Record<string, unknown>)[field];
          for (const field of ["cateid", "assetid", "fromid", "targetid"]) if ((opening as Record<string, unknown>)[field] === null) delete (opening as Record<string, unknown>)[field];
          const result = await this.client.syncBills(account, { bills: { changelist: [opening] } });
          await this.acceptSyncBillResult(account, result, [id]);
          await this.syncUnlocked(account);
          const confirmed = await this.store.getBill(account.id, id);
          if (!confirmed || recoveryFingerprint(publicBill(cachedBillObject(confirmed))) !== recoveryFingerprint(expected)) {
            throw writeConfirmationFailed("借贷起始账单账户变更未完全确认，禁止重放，请核对私人回执");
          }
        }
        const changed = { ...debt, loan: { ...loan, accountId: newId } };
        if (String(loan.accountId) !== newId) {
          await this.client.submitAssetBalance(account, changed, Number(debt.money), {
            bookid: String(raw.bookid), accountId: newId, images: raw.images ?? [], remark: String(raw.remark ?? ""),
          });
        }
        const confirmedDebts = await this.client.listDebtAccounts(account, direction, Number(debt.status) as 0 | 1);
        const confirmedDebt = confirmedDebts.find((value) => String(value.id) === String(debt.id));
        if (!confirmedDebt || recoveryFingerprint(confirmedDebt) !== recoveryFingerprint(changed)) {
          throw writeConfirmationFailed("借贷资金账户恢复后未完全确认，请先刷新核对");
        }
        // These synthetic opening records do not always receive an incremental timestamp.
        let cursor = { bookid: GLOBAL_SYNC_BOOK_ID, pageoffset: 0, pagesign: "" };
        let confirmedRaw: Record<string, unknown> | undefined;
        for (let pageIndex = 0; pageIndex < MAX_SYNC_PAGES; pageIndex++) {
          const page = await this.client.pullBills(account, cursor);
          confirmedRaw ??= page.changes.find((bill) => String(bill.id) === id);
          if (page.hasmore === 0) break;
          cursor = { bookid: page.bookid, pageoffset: page.pageoffset, pagesign: page.pagesign };
        }
        if (!confirmedRaw || recoveryFingerprint(publicBill(confirmedRaw)) !== recoveryFingerprint(expected)) {
          throw writeConfirmationFailed("借贷资产已更新，原起始账单尚未完全确认，请先核对，禁止重放");
        }
        await this.store.saveConfirmedBills(account.id, [confirmedRaw], true);
        await this.store.invalidateCatalogCache(account.id, "assets", "");
        return { dryRun: false, bill: publicBill(confirmedRaw) };
      });
    });
  }

  /** Rebuild one immutable receipt with explicit new-ID consent and a private pre-deletion receipt. */
  async rebuildReimbursement(accountId: number, input: {
    reimbursementBillId: string; oldAssetId: string; newAssetId: string; currency: string;
    confirmNewId: boolean; dryRun?: boolean;
  }): Promise<{ dryRun: boolean; previousBillId: string; bill: Record<string, unknown> }> {
    if (!this.recoveryRoot) throw new AppError("RECOVERY_DISABLED", "本机尚未启用恢复", 403);
    return this.withBillAccount(accountId, async (account) => {
      const id = normalizeBillId(input.reimbursementBillId), oldId = normalizeRequiredAssetId(input.oldAssetId), newId = normalizeRequiredAssetId(input.newAssetId);
      await this.syncUnlocked(account);
      const row = await this.store.getBill(account.id, id);
      if (!row) throw new AppError("BILL_NOT_FOUND", "原报销到账不存在，请核对是否已经重建", 404);
      const child = cachedBillObject(row), originalChild = publicBill(child);
      requireOwnedBill(child, account.uid, true);
      if (Number(child.type) !== 21 || String(child.assetid) !== oldId || !input.confirmNewId) {
        throw new AppError("RECOVERY_SCENARIO_INVALID", "仅支持已明确允许更换编号的原报销到账");
      }
      const assets = await this.loadAssets(account, { forceRefresh: true, allowStale: false });
      const target = assets.find((asset) => String(asset.id) === newId && Number(asset.status) === 0);
      if (!target || assets.some((asset) => String(asset.id) === oldId) || await this.resolvedAssetCurrency(account, target) !== input.currency) {
        throw new AppError("RECOVERY_ASSET_INVALID", "新旧资产状态或币种不符");
      }
      const sourceId = relationshipSourceId(billExtra(child).bxsid, "报销");
      const sourceRow = await this.store.getBill(account.id, sourceId);
      if (!sourceRow) throw new AppError("BILL_NOT_FOUND", "报销源账单不存在", 404);
      const source = cachedBillObject(sourceRow), originalSource = publicBill(source);
      requireOwnedBill(source, account.uid, true);
      refundRelationshipMap(source);
      const relationships = reimbursementRelationshipMap(source);
      if (Number(source.type) !== 5 || relationships.size !== 1 || !relationships.has(id)
        || String(source.bookid) !== String(child.bookid)) throw new AppError("RECOVERY_RELATIONSHIP_CONFLICT", "报销关系不符合单条恢复条件");
      if (originalChild.excludeFromIncomeExpense || originalChild.excludeFromBudget) {
        throw new AppError("RECOVERY_FLAGS_UNSUPPORTED", "不能重建带特殊统计标志的报销到账");
      }
      const category = normalizeCategoryId(child.cateid as string), sourceCategory = normalizeCategoryId(source.cateid as string);
      await this.validateWriteReferences(account, String(child.bookid), 0, category, newId, tagIdsFrom(child));
      const currency = billExtra(child).curr as Record<string, unknown> | undefined;
      if (currency && String(currency.ts ?? input.currency) !== input.currency) throw new AppError("RECOVERY_CURRENCY_MISMATCH", "原换算币种不符");
      if (input.dryRun !== false) return { dryRun: true, previousBillId: id, bill: { ...originalChild, assetId: newId } };
      return this.withBusinessWrite(account, tagIdsFrom(child), async () => {
        saveRecoveryRecord(this.recoveryRoot!, account.uid, id, { child, source, newAssetId: newId, at: this.now() });
        let phase = "before-delete";
        let newIdValue: string | undefined;
        try {
          const deletion = await this.client.syncBills(account, { bills: { dellist: [id] } });
          await this.acceptSyncBillResult(account, deletion, [id]);
          phase = "deleted";
          await this.syncUnlocked(account);
          const afterDelete = await this.store.getBill(account.id, sourceId);
          if (await this.store.getBill(account.id, id) || !afterDelete || reimbursementRelationshipMap(cachedBillObject(afterDelete)).size !== 0) {
            throw writeConfirmationFailed("未确认原报销到账删除及关系清空");
          }
          if (category !== sourceCategory) {
            await this.client.modifyBillCategory(account, sourceId, category);
            phase = "temporary-source-category";
          }
          const returned = await this.client.reimburseBills(account, {
            allocations: { [sourceId]: currency ? { curr: currency } : { money: Number(child.money) } },
            assetId: newId, time: Number(child.time), remark: String(child.remark ?? ""), tagIds: tagIdsFrom(child),
            imageKeys: Array.isArray(child.images) ? child.images as string[] : [],
          });
          phase = "created";
          await this.saveConfirmedBillsAndSync(account, returned.bills);
          const currentSource = await this.store.getBill(account.id, sourceId);
          const map = currentSource && reimbursementRelationshipMap(cachedBillObject(currentSource));
          if (!map || map.size !== 1) throw writeConfirmationFailed("未确认唯一的新报销到账");
          newIdValue = [...map.keys()][0]!;
          if (category !== sourceCategory) {
            await this.client.modifyBillCategory(account, sourceId, sourceCategory);
            await this.syncUnlocked(account);
          }
          const [newChildRow, newSourceRow] = await Promise.all([this.store.getBill(account.id, newIdValue), this.store.getBill(account.id, sourceId)]);
          const actual = newChildRow && publicBill(cachedBillObject(newChildRow));
          const ignoreCreation = (value: Record<string, unknown>) => {
            const { id: _, createTime: __, updateTime: ___, ...rest } = value;
            return recoveryFingerprint(rest);
          };
          if (!actual || ignoreCreation(actual) !== ignoreCreation({ ...originalChild, assetId: newId })
            || !newSourceRow || recoveryFingerprint(publicBill(cachedBillObject(newSourceRow))) !== recoveryFingerprint({
              ...originalSource, reimbursementBillIds: [newIdValue],
            })) throw writeConfirmationFailed("新报销到账或原支出的字段未完全匹配");
          return { dryRun: false, previousBillId: id, bill: actual };
        } catch (error) {
          throw new AppError("RECOVERY_PARTIAL", `报销恢复停在 ${phase}，原编号 ${id}，新编号 ${newIdValue ?? "尚未确认"}，私人回执已保存。${safeError(error).message}。必须刷新核查，禁止重放`, 502);
        } finally { await this.store.invalidateCatalogCache(account.id, "assets", ""); }
      });
    });
  }

  /** Discard a wallet created by an unsuccessful recovery, never one referenced by bills. */
  async discardUnusedWallet(accountId: number, input: { assetId: string; expectedBalance: number }): Promise<{ assetId: string }> {
    if (!this.recoveryRoot) throw new AppError("RECOVERY_DISABLED", "本机尚未启用恢复", 403);
    return this.withBillAccount(accountId, async (account) => {
      const id = normalizeRequiredAssetId(input.assetId);
      await this.syncUnlocked(account);
      const assets = await this.loadAssets(account, { forceRefresh: true, allowStale: false });
      const asset = assets.find((value) => String(value.id) === id);
      if (!asset || publicUserId(asset.userid) !== account.uid || Number(asset.type) !== 1 || Number(asset.stype) !== 14
        || Number(asset.money) !== input.expectedBalance) throw new AppError("RECOVERY_ASSET_INVALID", "钱包所有者、类型或预期余额不符");
      const rows = await this.store.listBills(account.id, { limit: BILL_SCAN_LIMIT });
      if (rows.map(cachedBillObject).some((bill) => [bill.assetid, bill.fromid, bill.targetid].some((value) => String(value) === id))) {
        throw new AppError("RECOVERY_ASSET_IN_USE", "钱包仍关联账单，禁止删除", 409);
      }
      return this.withBusinessWrite(account, [], async () => {
        try {
          await this.client.deleteUnusedWallet(account, id);
          const refreshed = await this.loadAssets(account, { forceRefresh: true, allowStale: false });
          if (refreshed.some((value) => String(value.id) === id)) throw writeConfirmationFailed("未确认无账单钱包已移除");
          return { assetId: id };
        } finally { await this.store.invalidateCatalogCache(account.id, "assets", ""); }
      });
    });
  }

  /** Conditional balance restoration after authorized historical recovery; creates no bill. */
  async restoreAssetBalance(accountId: number, input: {
    assetId: string; currency: string; expectedBalance: number; balance: number;
  }): Promise<{ assetId: string; balance: number }> {
    if (!this.recoveryRoot) throw new AppError("RECOVERY_DISABLED", "本机尚未启用恢复", 403);
    return this.withBillAccount(accountId, async (account) => {
      const id = normalizeRequiredAssetId(input.assetId);
      for (const money of [input.expectedBalance, input.balance]) {
        if (!Number.isFinite(money) || Math.abs(money) > MAX_MONEY || binaryRound(money, 2) !== money) {
          throw new AppError("RECOVERY_INPUT_INVALID", "恢复余额必须是有效的两位小数金额");
        }
      }
      await this.syncUnlocked(account);
      const assets = await this.loadAssets(account, { forceRefresh: true, allowStale: false });
      const asset = assets.find((candidate) => String(candidate.id) === id);
      if (!asset || ![1, 2, 3].includes(Number(asset.type)) || ![0, 2].includes(Number(asset.status))
        || publicUserId(asset.userid) !== account.uid || await this.resolvedAssetCurrency(account, asset) !== input.currency) {
        throw new AppError("RECOVERY_ASSET_INVALID", "资产所有者、类型、状态或币种不符", 403);
      }
      if (Number(asset.money) !== input.expectedBalance) {
        throw new AppError("RECOVERY_BALANCE_CONFLICT", "当前余额已改变，必须重新核对，不能覆盖", 409);
      }
      if (input.balance === input.expectedBalance) return { assetId: id, balance: input.balance };
      return this.withBusinessWrite(account, [], async () => {
        try {
          await this.client.submitAssetBalance(account, asset, input.balance);
          const refreshed = await this.loadAssets(account, { forceRefresh: true, allowStale: false });
          const confirmed = refreshed.find((candidate) => String(candidate.id) === id);
          if (!confirmed || recoveryFingerprint(confirmed) !== recoveryFingerprint({ ...asset, money: input.balance })) {
            throw writeConfirmationFailed("资产余额恢复后字段未完全确认，请刷新核对，不得直接重试");
          }
          return { assetId: id, balance: input.balance };
        } finally {
          await this.store.invalidateCatalogCache(account.id, "assets", "");
        }
      });
    });
  }

  /** Asset-only relinking, or explicitly authorized new-ID restoration of missing transfers. */
  async recoverAssetBills(accountId: number, input: RecoverAssetBillsInput): Promise<{
    dryRun: boolean; bills: Record<string, unknown>[]; skippedBillIds: string[];
    replacements: { previousBillId: string; billId: string }[];
  }> {
    if (!this.recoveryRoot) throw new AppError("RECOVERY_DISABLED", "本机尚未启用账单恢复", 403);
    return this.withBillAccount(accountId, async (account) => {
      const ids = input.billIds.map(normalizeBillId);
      if (!ids.length || ids.length > 100 || new Set(ids).size !== ids.length) {
        throw new AppError("RECOVERY_INPUT_INVALID", "恢复范围必须为 1 至 100 个不同账单 ID");
      }
      const oldId = normalizeRequiredAssetId(input.oldAssetId);
      const newId = normalizeRequiredAssetId(input.newAssetId);
      if (oldId === newId) throw new AppError("RECOVERY_INPUT_INVALID", "新旧资产不能相同");
      await this.syncUnlocked(account);
      const assets = await this.loadAssets(account, { forceRefresh: true, allowStale: false });
      const oldAsset = assets.find((asset) => String(asset.id) === oldId);
      if (oldAsset) {
        throw new AppError("RECOVERY_OLD_ASSET_EXISTS", "旧资产仍存在，不能按删除资产恢复");
      }
      const target = assets.find((asset) => String(asset.id) === newId && Number(asset.status) === 0);
      if (!target || await this.resolvedAssetCurrency(account, target) !== input.currency) {
        throw new AppError("RECOVERY_CURRENCY_MISMATCH", "新资产不存在、不可用或币种不符");
      }
      const backup = input.backupPath === undefined ? undefined
        : readRecoveryBackup(this.recoveryRoot, input.backupPath, account.uid, ids);
      if (backup) {
        const oldAsset = backup.assets.find((asset) => String(asset.id) === oldId);
        if (!oldAsset || await this.resolvedAssetCurrency(account, oldAsset) !== input.currency) {
          throw new AppError("RECOVERY_CURRENCY_MISMATCH", "备份中的旧资产币种不符");
        }
      }
      const all = backup ? (await this.store.listBills(account.id, { limit: BILL_SCAN_LIMIT })).map(cachedBillObject) : [];
      const usedIds = new Set(all.map((raw) => String(raw.id)));
      const prepared: Record<string, unknown>[] = [];
      const skippedBillIds: string[] = [];
      const replacements: { previousBillId: string; billId: string }[] = [];
      for (let index = 0; index < ids.length; index++) {
        const id = ids[index]!;
        const row = await this.store.getBill(account.id, id);
        const current = row ? cachedBillObject(row) : undefined;
        const original = backup?.bills[index] ?? current;
        if (!original || String(original.id) !== id) throw new AppError("RECOVERY_BILL_MISSING", "原始账单不存在", 404);
        requireOwnedBill(original, account.uid, true);
        refundRelationshipMap(original);
        if ([6, 7].includes(Number(original.type))) {
          throw new AppError("RECOVERY_DEBT_TOOL_REQUIRED", "借贷起始记录必须使用 recover_debt_wallet，同时恢复并核验起始账单和借贷资金账户");
        }
        if (![0, 1, 2, 3, 4, 5, 9].includes(Number(original.type))) {
          throw new AppError("RECOVERY_SCENARIO_INVALID", "旧退款、报销到账与利息记录不能通过通用关联工具改写，请使用专用恢复工具并核实分类");
        }
        await this.requireWritableBook(account, String(original.bookid));
        const referencesOld = [original.assetid, original.fromid, original.targetid].some((value) => String(value) === oldId);
        if (!referencesOld) {
          if (!backup && [original.assetid, original.fromid, original.targetid].some((value) => String(value) === newId)) {
            skippedBillIds.push(id);
            continue;
          }
          throw new AppError("RECOVERY_REFERENCE_MISMATCH", "账单不关联指定的旧资产");
        }
        const raw = remapBillAsset(original, oldId, newId);
        if (backup) {
          if (![2, 3].includes(Number(raw.type))) throw new AppError("RECOVERY_SCENARIO_INVALID", "备份恢复仅支持转账和还款");
          if (current) {
            if (recoveryFingerprint(publicBill(current)) !== recoveryFingerprint(publicBill(raw))) {
              throw new AppError("RECOVERY_ID_CONFLICT", "原编号已有不同账单，禁止覆盖", 409);
            }
            skippedBillIds.push(id);
            continue;
          }
          const candidate = all.find((bill) => Number(bill.type) === Number(raw.type)
            && String(bill.fromid) === String(raw.fromid) && String(bill.targetid) === String(raw.targetid)
            && Number(bill.money) === Number(raw.money) && Math.abs(Number(bill.time) - Number(raw.time)) <= 120);
          if (candidate) {
            if (recoveryFingerprint({ ...publicBill(candidate), id }) !== recoveryFingerprint(publicBill(raw))) {
              throw new AppError("RECOVERY_DUPLICATE_CANDIDATE", `发现可能重复的账单 ${String(candidate.id)}，请先核实`, 409);
            }
            skippedBillIds.push(id);
            replacements.push({ previousBillId: id, billId: String(candidate.id) });
            continue;
          }
          if (input.dryRun === false && !input.recreateMissing) {
            throw new AppError("RECOVERY_NEW_ID_CONSENT_REQUIRED", "已删除的原编号可能有服务端删除标记，执行前须明确允许新编号恢复", 409);
          }
          if (input.recreateMissing && input.dryRun === false) {
            do raw.id = createBillId(this.now()); while (usedIds.has(String(raw.id)));
            usedIds.add(String(raw.id));
            replacements.push({ previousBillId: id, billId: String(raw.id) });
          }
        }
        // status=1 means already synced; even a restored original ID must be uploaded as changed.
        raw.status = 2;
        raw.updatetime = Math.floor(this.now() / 1000);
        for (const field of DISPLAY_FIELDS) delete raw[field];
        // API snapshots contain null references; Gson omits these optional fields on upload.
        for (const field of ["cateid", "assetid", "fromid", "targetid"]) if (raw[field] === null) delete raw[field];
        if (backup) {
          const from = assets.find((asset) => String(asset.id) === String(raw.fromid));
          const to = assets.find((asset) => String(asset.id) === String(raw.targetid));
          if (!from || !to || await this.resolvedAssetCurrency(account, from) !== input.currency
            || await this.resolvedAssetCurrency(account, to) !== input.currency) {
            throw new AppError("RECOVERY_CURRENCY_MISMATCH", "历史转账的资产不存在或币种不符");
          }
          raw.cateid = "-1";
          raw.assetid = "-1";
          raw.fromact = String(from.name ?? "");
          raw.targetact = String(to.name ?? "");
          raw.descinfo = `${raw.fromact}->${raw.targetact}`;
          raw.extra ??= { transfee: 0 };
        }
        prepared.push(raw);
      }
      if (input.dryRun !== false || prepared.length === 0) {
        return { dryRun: input.dryRun !== false, bills: prepared.map(publicBill), skippedBillIds, replacements };
      }
      const maxTags = Math.max(...prepared.map((raw) => tagIdsFrom(raw).length));
      return this.withBusinessWrite(account, Array(maxTags).fill(""), async () => {
        try {
          const result = await this.client.syncBills(account, { bills: { changelist: prepared } });
          await this.acceptSyncBillResult(account, result, prepared.map((raw) => String(raw.id)));
          await this.confirmWrite(() => this.syncUnlocked(account));
          const confirmed: Record<string, unknown>[] = [];
          for (const expected of prepared) {
            const row = await this.store.getBill(account.id, String(expected.id));
            const actual = row && publicBill(cachedBillObject(row));
            if (!actual || recoveryFingerprint(actual) !== recoveryFingerprint(publicBill(expected))) {
              throw writeConfirmationFailed(`恢复后字段未完全确认：${String(expected.id)}；请刷新核查，不得重放整批`);
            }
            confirmed.push(actual);
          }
          return { dryRun: false, bills: confirmed, skippedBillIds, replacements };
        } finally {
          await this.store.invalidateCatalogCache(account.id, "assets", "");
        }
      });
    });
  }

  /** 目录批量写入不是事务：失败也清缓存，按输入顺序报告已完成和未确认项。 */
  private async withCatalogWrite<T>(
    account: QianjiAccount,
    kind: "categories" | "tags",
    total: number,
    operation: (markRemoteSuccess: () => void) => Promise<T>,
    refreshBills = false,
  ): Promise<T> {
    return this.withBusinessWrite(account, [], async () => {
      let completed = 0;
      let result: T | undefined;
      let failed = false;
      let failure: unknown;
      try {
        result = await operation(() => {
          completed += 1;
        });
      } catch (error) {
        failed = true;
        failure = error;
      }
      // 不依赖账本列表是否存在；也清除默认作用域和已不在列表里的缓存。
      // 即使请求报错也清除，因为响应丢失不能证明远端没有写入。
      let cacheFailure: unknown;
      try {
        await this.store.invalidateCatalogCache(account.id, kind);
        if (refreshBills && completed > 0) {
          await this.store.invalidateCatalogCache(account.id, "assets", "");
          await this.syncUnlocked(account);
        }
      } catch (error) {
        cacheFailure = error;
      }
      if (failed || cacheFailure !== undefined) {
        if (completed > 0) {
          const progress = {
            completed: Array.from({ length: completed }, (_, index) => index + 1),
            unconfirmed: failed && completed < total ? [completed + 1] : [],
            notAttempted: failed ? Array.from({ length: Math.max(0, total - completed - 1) }, (_, index) => completed + index + 2) : [],
          };
          const cause = safeError(failed ? failure : cacheFailure);
          throw new AppError(
            failed ? "WRITE_PARTIAL" : "WRITE_CONFIRMATION_FAILED",
            `目录写入结果（序号从 1 开始）：${JSON.stringify(progress)}。${cause.code}：${cause.message}。` +
              (cacheFailure !== undefined ? "本地缓存更新失败，请先调用 refresh_cache。" : "请查询目录核对未确认项。") +
              "已完成项不得重试，未确认项不代表失败，不得直接重试整个批次。",
            502,
          );
        }
        if (failed) {
          const cause = safeError(failure);
          throw new AppError(cause.code,
            `${cause.message}。第 1 项未确认，后续项未执行；请先刷新并核对目录，不得直接重试。` +
              (cacheFailure !== undefined ? "本地缓存清理失败，请先调用 refresh_cache。" : ""),
            cause.httpStatus);
        }
        throw cacheFailure;
      }
      return result as T;
    });
  }

  /** 按钱迹账号类型校验单笔账单的标签数量。 */
  private async withBusinessWrite<T>(
    account: QianjiAccount,
    tagIds: string[],
    operation: () => Promise<T>,
  ): Promise<T> {
    const vip = isVip(await this.loadUser(account, false, false), this.now());
    const tagLimit = vip ? 8 : 1;
    if (tagIds.length > tagLimit) {
      throw new AppError("TAG_LIMIT_EXCEEDED", `${vip ? "VIP" : "非 VIP"} 每次写入最多使用 ${tagLimit} 个标签`);
    }
    return operation();
  }

  /** 在唯一入口处刷新部分成功后的本地状态并返回逐项结果。 */
  private async acceptSyncBillResult(
    account: QianjiAccount,
    result: SyncBillResult,
    expectedIds: string[],
  ): Promise<void> {
    const inspected = inspectWriteResult(result, expectedIds);
    if (!inspected.error) return;
    if (inspected.appliedIds.length > 0) {
      try {
        await this.store.invalidateCatalogCache(account.id, "assets", "");
        await this.syncUnlocked(account);
      } catch (error) {
        throw new AppError(
          inspected.error.code,
          `${inspected.error.message}，本地缓存刷新失败：${safeError(error).message}，请先调用 refresh_cache 再继续`,
          inspected.error.httpStatus,
        );
      }
    }
    throw inspected.error;
  }

  /** 将远端写入后的本地确认失败转换为可恢复的稳定错误。 */
  private async confirmWrite<T>(confirm: () => T | Promise<T>): Promise<T> {
    try {
      return await confirm();
    } catch (error) {
      throw writeConfirmationFailed(`远端已成功写入，但本地缓存确认失败：${safeError(error).message}`);
    }
  }

  /** 保存上游返回的关联账单并立即同步最终状态。 */
  private async saveConfirmedBillsAndSync(
    account: QianjiAccount,
    bills: Record<string, unknown>[],
  ): Promise<void> {
    await this.store.saveConfirmedBills(account.id, bills, true);
    await this.syncUnlocked(account);
  }

  /** 立即拒绝登录初始化期间的账单操作，并在后台失败后提供显式恢复动作。 */
  private requireDataSyncIdle(accountId: number): void {
    this.requireDataSyncNotRunning(accountId);
    const failure = this.initialSyncFailures.get(accountId);
    if (failure) throw failure;
  }

  /** 立即拒绝仍在进行的登录初始化。 */
  private requireDataSyncNotRunning(accountId: number): void {
    if (this.initializingAccounts.has(accountId)) {
      throw new AppError("QIANJI_DATA_SYNCING", "钱迹账单正在同步，请稍后再试", 409);
    }
  }

  /** 在首次同步门禁内串行执行账单操作。 */
  private async withBillAccount<T>(
    accountId: number,
    operation: (account: QianjiAccount) => Promise<T>,
  ): Promise<T> {
    this.requireDataSyncIdle(accountId);
    return this.withAccount(accountId, async (account) => {
      this.requireDataSyncIdle(accountId);
      return operation(account);
    });
  }

  /** 登录成功后启动一次后台账单同步，并保留失败供后续调用显式处理。 */
  private startInitialSync(accountId: number): void {
    if (this.initialSyncs.has(accountId)) return;
    this.initializingAccounts.add(accountId);
    this.initialSyncFailures.delete(accountId);
    const task = this.withAccount(accountId, async (account) => this.syncUnlocked(account))
      .catch((error) => {
        this.initialSyncFailures.set(accountId, this.initialSyncFailure(error));
      })
      .finally(() => {
        this.initializingAccounts.delete(accountId);
        if (this.initialSyncs.get(accountId) === task) this.initialSyncs.delete(accountId);
      });
    this.initialSyncs.set(accountId, task);
  }

  /** 将后台同步异常转换为不会泄露内部信息的稳定恢复错误。 */
  private initialSyncFailure(error: unknown): AppError {
    const cause = safeError(error);
    return cause.code === "QIANJI_TOKEN_INVALID"
      ? cause
      : new AppError(
          "QIANJI_INITIAL_SYNC_FAILED",
          `钱迹账单初始化失败：${cause.message}，请调用 refresh_cache 重试`,
          cause.httpStatus,
        );
  }

  /** 在账号级串行锁内重新读取绑定，避免使用过期的请求期账号快照。 */
  private async withAccount<T>(
    accountId: number,
    operation: (account: QianjiAccount) => Promise<T>,
  ): Promise<T> {
    // ponytail: 进程内账号锁符合单实例约束，支持多副本前改用数据库级锁。
    return this.withLock(`account:${accountId}`, async () => {
      const account = await this.store.requireAccount(accountId);
      return inTimeZone(account.timeZone, () => operation(account));
    });
  }

  /** 使用 Promise 尾链串行执行同一键的任务，并在队列耗尽后释放锁记录。 */
  private async withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release = (): void => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    // 新任务先挂到当前尾部，再等待前序完成，这样并发调用不会同时越过锁。
    const tail = previous.then(() => current);
    this.locks.set(key, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  /** 拉取完整增量分页，并把数据变化与最终游标作为一个事务提交。 */
  private async syncUnlocked(account: QianjiAccount, full = false): Promise<void> {
    const initialLasttimes = full ? undefined : await this.store.getSyncState(account.id);
    let bookid = GLOBAL_SYNC_BOOK_ID;
    let pageoffset = 0;
    let pagesign = "";
    let finalLasttimes: unknown;
    const seen = new Set<string>();
    const pages: PullPage[] = [];

    // 先在内存中收齐所有分页，避免部分分页与中间游标提前落库。
    while (true) {
      let page: PullPage;
      try {
        page = await this.client.pullBills(account, {
          bookid,
          pageoffset,
          pagesign,
          lasttimes: initialLasttimes,
        });
      } catch (error) {
        if (
          error instanceof AppError &&
          ["QIANJI_TOKEN_INVALID", "QIANJI_SIGNATURE_REJECTED", "QIANJI_BUSINESS_ERROR", "SYNC_CURSOR_INVALID"].includes(error.code)
        ) {
          throw error;
        }
        throw new AppError("SYNC_PAGE_FAILED", "钱迹同步分页失败", 502);
      }
      pages.push(page);
      finalLasttimes = page.lasttimes;
      if (page.hasmore === 0) break;
      if (pages.length >= MAX_SYNC_PAGES) {
        throw new AppError("SYNC_PAGE_LIMIT_EXCEEDED", `钱迹同步超过 ${MAX_SYNC_PAGES} 页上限`, 502);
      }

      const cursor = `${page.bookid}:${page.pageoffset}:${page.pagesign}`;
      if (seen.has(cursor) || (page.bookid === bookid && page.pageoffset === pageoffset && page.pagesign === pagesign)) {
        throw new AppError("SYNC_CURSOR_INVALID", "钱迹同步游标没有前进", 502);
      }
      seen.add(cursor);
      bookid = page.bookid;
      pageoffset = page.pageoffset;
      pagesign = page.pagesign;
    }
    if (finalLasttimes === undefined) {
      throw new AppError("SYNC_CURSOR_INVALID", "钱迹同步响应缺少 lasttimes", 502);
    }

    try {
      const invalidatedCategoryScopes = pages.flatMap((page) => page.categories
        .map((category) => String(category.bookid ?? page.bookid))
        .filter((bookId) => bookId !== GLOBAL_SYNC_BOOK_ID));
      const changes = pages.flatMap((page) => page.changes);
      const currentIds = new Set(changes.map((bill) => String(bill.id)));
      const absentIds = full ? (await this.store.listBills(account.id, { limit: BILL_SCAN_LIMIT }))
        .filter((row) => !currentIds.has(row.id)).map((row) => row.id) : [];
      await this.store.applySyncBatch(account.id, {
        changes,
        deletes: [...new Set([...pages.flatMap((page) => page.deletes), ...absentIds])],
        invalidatedCategoryScopes,
        lasttimes: finalLasttimes,
      });
      this.billSyncTimes.set(account.id, Math.floor(this.now() / 1000));
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("DATABASE_TRANSACTION_FAILED", "同步事务失败并已回滚", 500);
    }
  }

  /** 读取目录缓存，过期时刷新，并按调用方策略决定是否允许使用陈旧快照。 */
  private async loadCatalog(
    account: QianjiAccount,
    kind: CatalogKind,
    scope: string,
    refresh: (cached?: CatalogCache) => Promise<Record<string, unknown>[]>,
    options: CatalogOptions = {},
  ): Promise<Record<string, unknown>[]> {
    const cached = await this.store.getCatalogCache(account.id, kind, scope);
    if (!options.forceRefresh && cached && this.isCatalogFresh(account, kind, cached)) return cached.data;
    try {
      const data = await refresh(options.forceRefresh || cached?.data.length === 0 ? undefined : cached);
      await this.store.setCatalogCache(account.id, kind, scope, data);
      return data;
    } catch (error) {
      if (options.allowStale !== false && cached) return cached.data;
      throw error;
    }
  }

  /** 读取用户缓存，过期时通过客户端初始化接口同时刷新用户和账本。 */
  private async loadUser(
    account: QianjiAccount,
    forceRefresh = false,
    allowStale = true,
  ): Promise<Record<string, unknown>> {
    const cached = await this.store.getUserCache(account.id);
    if (!forceRefresh && cached && this.now() - cached.refreshedAtMs < USER_CACHE_TTL_MS) return cached.data;
    try {
      const refreshed = await this.client.initialize(account, cached ? isVip(cached.data, this.now()) : false);
      const refreshedAtMs = this.now();
      const user = userWithConfig(refreshed.user, refreshed.userConfig);
      await this.store.setUserCache(account.id, user, refreshedAtMs);
      await this.store.setCatalogCache(account.id, "books", "", refreshed.books, refreshedAtMs);
      return user;
    } catch (error) {
      if (!forceRefresh && allowStale && cached) return cached.data;
      throw error;
    }
  }

  /** 旧用户快照不含币种配置时强制初始化一次，避免猜测本位币。 */
  private async loadUserWithCurrencyConfig(account: QianjiAccount): Promise<Record<string, unknown>> {
    const user = await this.loadUser(account);
    return isCurrencySymbol(String(user.__baseCurrency ?? ""))
      ? user
      : this.loadUser(account, true, false);
  }

  /** 读取完整账本目录，隐藏过滤由公开读取方法负责。 */
  private loadBooks(
    account: QianjiAccount,
    options?: CatalogOptions,
  ): Promise<Record<string, unknown>[]> {
    return this.loadCatalog(account, "books", "", () => this.client.listBooks(account, true), options);
  }

  /** 读取完整资产目录，隐藏过滤由公开读取方法负责。 */
  private loadAssets(
    account: QianjiAccount,
    options?: CatalogOptions,
  ): Promise<Record<string, unknown>[]> {
    return this.loadCatalog(account, "assets", "", () => this.client.listAssets(account, true), options);
  }

  /** 读取仅供跨币种校验和换算使用的内部币种目录。 */
  private loadCurrencies(
    account: QianjiAccount,
    options?: CatalogOptions,
  ): Promise<Record<string, unknown>[]> {
    return this.loadCatalog(account, "currencies", "", () => this.client.listCurrencies(account), options);
  }

  /** 按 APP 的普通账单本地增量语义更新已有资产快照，不触发资产接口刷新。 */
  private async updateCachedCommonBillAssets(
    accountId: number,
    previous: Record<string, unknown> | undefined,
    current: Record<string, unknown> | undefined,
  ): Promise<void> {
    const deltas = new Map<string, number>();
    for (const [bill, direction] of [[previous, -1], [current, 1]] as const) {
      if (!bill) continue;
      const type = Number(bill.type);
      const assetId = String(bill.assetid ?? "-1");
      if (![0, 1, 5].includes(type) || !isPositiveLongId(assetId)) continue;
      const money = Number(bill.money);
      if (!Number.isFinite(money)) throw new AppError("QIANJI_RESPONSE_INVALID", "钱迹确认账单金额无效", 502);
      const conversion = publicCurrencyConversion(bill);
      const assetMoney = conversion?.targetAmount === undefined ? money : Number(conversion.targetAmount);
      const effect = decimalMultiply(assetMoney, (type === 1 ? 1 : -1) * direction);
      deltas.set(assetId, decimalAdd(deltas.get(assetId) ?? 0, effect));
    }
    for (const [assetId, delta] of deltas) if (delta === 0) deltas.delete(assetId);
    if (deltas.size === 0) return;

    const cached = await this.store.getCatalogCache(accountId, "assets", "");
    if (!cached) return;
    const data = cached.data.map((asset) => {
      const delta = deltas.get(String(asset.id));
      if (delta === undefined) return asset;
      const money = Number(asset.money ?? 0);
      if (!Number.isFinite(money)) throw new AppError("QIANJI_RESPONSE_INVALID", "资产缓存余额无效", 502);
      return { ...asset, money: decimalAdd(money, delta) };
    });
    await this.store.setCatalogCache(accountId, "assets", "", data, cached.refreshedAtMs);
  }

  /** 强制读取并校验分类上下文，供改名和层级调整使用，避免陈旧缓存选错接口。 */
  private async loadWritableCategoryContexts(account: QianjiAccount, ids: string[]) {
    const options = { forceRefresh: true, allowStale: false };
    const books = await this.loadBooks(account, options);
    const contexts = new Map<string, { bookId: string; type: 0 | 1; parentId: string; icon?: string }>();
    for (const bookId of new Set([GLOBAL_SYNC_BOOK_ID, ...books.map((book) => String(book.bookid))])) {
      const roots = await this.loadCategories(account, bookId, options);
      for (const root of roots) {
        for (const category of [root, ...categoryChildren(root)]) {
          const id = String(category.id);
          if (!ids.includes(id)) continue;
          const type = Number(category.type);
          if (type !== 0 && type !== 1) throw new AppError("QIANJI_RESPONSE_INVALID", "钱迹返回了无效分类类型", 502);
          contexts.set(id, { bookId, type, parentId: String(category.parentid ?? "-1"),
            ...(typeof category.icon === "string" ? { icon: category.icon } : {}) });
        }
      }
      if (contexts.size === ids.length) break;
    }
    if (contexts.size !== ids.length) throw crossAccount("分类");
    for (const bookId of new Set([...contexts.values()].map((context) => context.bookId))) {
      await this.requireWritableBook(account, bookId);
    }
    return contexts;
  }

  /** 读取指定账本的完整分类目录。 */
  private loadCategories(
    account: QianjiAccount,
    bookId: string,
    options?: CatalogOptions,
  ): Promise<Record<string, unknown>[]> {
    return this.loadCatalog(
      account,
      "categories",
      bookId,
      () => this.client.listCategories(account, bookId, -1),
      options,
    );
  }

  /** 读取包含正常和归档标签的完整目录。 */
  private loadTags(
    account: QianjiAccount,
    options?: CatalogOptions,
  ): Promise<Record<string, unknown>[]> {
    return this.loadCatalog(
      account,
      "tags",
      "",
      () => this.client.listTags(account, -1, 0),
      options,
    );
  }

  /** 验证账本归属，新账本未命中时强制刷新一次以排除陈旧缓存。 */
  private async requireBook(
    account: QianjiAccount,
    bookId: string,
    options: CatalogOptions = {},
  ): Promise<Record<string, unknown> | undefined> {
    if (bookId === GLOBAL_SYNC_BOOK_ID) return undefined;
    const cachedWasFresh = this.isCatalogFresh(account, "books", await this.store.getCatalogCache(account.id, "books"));
    let books = await this.loadBooks(account, options);
    let book = books.find((candidate) => String(candidate.bookid) === bookId);
    if (book) return book;
    if (!options.forceRefresh && cachedWasFresh) {
      books = await this.loadBooks(account, { forceRefresh: true, allowStale: false });
      book = books.find((candidate) => String(candidate.bookid) === bookId);
      if (book) return book;
    }
    throw crossAccount("账本");
  }

  /** 拒绝官方标记为成员到期，或所有者 VIP 到期后的非默认账本写入。 */
  private async requireWritableBook(account: QianjiAccount, bookId: string): Promise<void> {
    const book = await this.requireBook(account, bookId, { allowStale: false });
    if (!book) return;
    if (
      Number(book.expired) === 1 &&
      String(book.userid) !== account.uid &&
      String(book.memberid) === account.uid
    ) throw new AppError("BOOK_EXPIRED", "该共享账本成员资格已到期，不能继续写入");
    if (String(book.userid) !== account.uid) return;
    let user = await this.loadUser(account, false, false);
    if (Number(user.vipend ?? 0) <= 0 || isVip(user, this.now())) return;
    user = await this.loadUser(account, true, false);
    if (!isVip(user, this.now())) throw new AppError("BOOK_EXPIRED", "该非默认账本已随 VIP 到期，不能继续写入");
  }

  /** 判断目录缓存是否有效，并排除已过期的外部成员账本快照。 */
  private isCatalogFresh(account: QianjiAccount, kind: CatalogKind, cached?: CatalogCache): boolean {
    if (!cached || cached.data.length === 0 || this.now() - cached.refreshedAtMs >= CATALOG_TTL_MS[kind]) return false;
    return kind !== "books" || !cached.data.some((book) =>
      Number(book.expired) === 1 && String(book.userid) !== account.uid && String(book.memberid) === account.uid
    );
  }

  /** 并行加载普通账单写入所需的资产、分类和标签目录。 */
  private async loadWriteReferences(
    account: QianjiAccount,
    bookId: string,
    forceRefresh = false,
  ): Promise<ReferenceCatalog> {
    const options = { forceRefresh, allowStale: false };
    const [assets, categories, tags] = await Promise.all([
      this.loadAssets(account, options),
      this.loadCategories(account, bookId, options),
      this.loadTags(account, options),
    ]);
    return { assets, categories, tags };
  }

  /** 校验普通账单引用归属，首次失败后强制刷新一次以排除缓存陈旧。 */
  private async validateWriteReferences(
    account: QianjiAccount,
    bookId: string,
    type: 0 | 1,
    categoryId: string,
    assetId: string,
    tagIds: string[],
  ): Promise<void> {
    await this.requireWritableBook(account, bookId);
    await this.validateAfterCatalogRefresh(
      (forceRefresh) => this.loadWriteReferences(account, bookId, forceRefresh),
      (references) => this.validateReferences(
        references,
        type,
        categoryId,
        assetId,
        tagIds,
      ),
    );
  }

  /** 引用未命中时强制刷新目录一次并重新校验。 */
  private async validateAfterCatalogRefresh<T, R>(
    load: (forceRefresh: boolean) => Promise<T>,
    validate: (references: T) => R,
  ): Promise<R> {
    try {
      return validate(await load(false));
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "CROSS_ACCOUNT_RESOURCE") throw error;
      return validate(await load(true));
    }
  }

  /** 对已加载的目录执行分类类型、资产和标签归属校验。 */
  private validateReferences(
    references: ReferenceCatalog,
    type: 0 | 1,
    categoryId: string,
    assetId: string,
    tagIds: string[],
  ): void {
    if (!references.categories.some((category) =>
      [category, ...categoryChildren(category)].some((item) =>
        String(item.id ?? item.cateid) === categoryId && Number(item.type ?? item.t) === type
      )
    )) throw crossAccount("分类");
    if (assetId !== "-1" && !references.assets.some((asset) => String(asset.id) === assetId)) throw crossAccount("资产");
    const availableTags = new Set(references.tags.map((tag) => String(tag.id)));
    if (tagIds.some((tagId) => !availableTags.has(tagId))) throw crossAccount("标签");
  }

  /** 并行加载退款、报销和转账共用的资产与标签目录。 */
  private async loadAssetAndTagReferences(
    account: QianjiAccount,
    forceRefresh = false,
  ): Promise<{ assets: Record<string, unknown>[]; tags: Record<string, unknown>[] }> {
    const options = { forceRefresh, allowStale: false };
    const [assets, tags] = await Promise.all([
      this.loadAssets(account, options),
      this.loadTags(account, options),
    ]);
    return { assets, tags };
  }

  /** 校验资产和标签归属，首次失败后强制刷新一次目录。 */
  private async validateAssetAndTags(account: QianjiAccount, assetId: string, tagIds: string[]): Promise<void> {
    const validate = ({ assets, tags }: { assets: Record<string, unknown>[]; tags: Record<string, unknown>[] }): void => {
      if (assetId !== "-1" && !assets.some((asset) => String(asset.id) === assetId)) throw crossAccount("资产");
      const availableTags = new Set(tags.map((tag) => String(tag.id)));
      if (tagIds.some((tagId) => !availableTags.has(tagId))) throw crossAccount("标签");
    };
    await this.validateAfterCatalogRefresh(
      (forceRefresh) => this.loadAssetAndTagReferences(account, forceRefresh),
      validate,
    );
  }

  private async assetCurrency(account: QianjiAccount, assetId: string): Promise<string | undefined> {
    if (assetId === "-1") return undefined;
    const asset = (await this.loadAssets(account, { allowStale: false }))
      .find((candidate) => String(candidate.id) === assetId);
    if (!asset) throw crossAccount("资产");
    return this.resolvedAssetCurrency(account, asset);
  }

  /** 按 APK 规则解析资产币种，原始值为空时使用账号本位币。 */
  private async resolvedAssetCurrency(account: QianjiAccount, asset: Record<string, unknown>): Promise<string> {
    const baseCurrency = String(asset.currency ?? "").trim()
      ? ""
      : requireBaseCurrency(await this.loadUserWithCurrencyConfig(account));
    return publicAssetCurrency(asset, baseCurrency);
  }

  /** 历史换算优先，无换算且无资产时按 APP 语义使用本位币。 */
  private async billSourceCurrency(account: QianjiAccount, raw: Record<string, unknown>): Promise<string> {
    return String(
      publicCurrencyConversion(raw)?.sourceCurrency ??
      await this.assetCurrency(account, String(raw.assetid ?? "-1")) ??
      requireBaseCurrency(await this.loadUserWithCurrencyConfig(account)),
    );
  }

  /** 校验转账双方资产、币种、信用账户要求及标签归属。 */
  private async validateTransferReferences(
    account: QianjiAccount,
    bookId: string,
    fromAssetId: string,
    targetAssetId: string,
    tagIds: string[],
    requireCreditTarget: boolean,
  ): Promise<{ from: Record<string, unknown>; target: Record<string, unknown> }> {
    if (fromAssetId === targetAssetId) throw new AppError("TRANSFER_ASSET_SAME", "转出和转入资产必须不同");
    await this.requireWritableBook(account, bookId);
    const validate = (
      { assets, tags }: { assets: Record<string, unknown>[]; tags: Record<string, unknown>[] },
    ): { from: Record<string, unknown>; target: Record<string, unknown> } => {
      const from = assets.find((asset) => String(asset.id) === fromAssetId);
      const target = assets.find((asset) => String(asset.id) === targetAssetId);
      if (!from || !target) throw crossAccount("资产");
      if ([5, 6].includes(Number(from.type)) || [5, 6].includes(Number(target.type))) {
        throw new AppError("TRANSFER_DEBT_LOAN_UNSUPPORTED", "当前不支持债务或借贷资产转账");
      }
      if (requireCreditTarget && Number(target.type) !== 2) {
        throw new AppError("CREDIT_ASSET_REQUIRED", "信用卡还款的目标资产必须是信用账户");
      }
      const availableTags = new Set(tags.map((tag) => String(tag.id)));
      if (tagIds.some((tagId) => !availableTags.has(tagId))) throw crossAccount("标签");
      return { from, target };
    };
    return this.validateAfterCatalogRefresh(
      (forceRefresh) => this.loadAssetAndTagReferences(account, forceRefresh),
      validate,
    );
  }

  /** 构造 APK `CurrencyExtra`，显式金额优先，省略时才按内部币种目录换算。 */
  private async buildCurrencyExtra(
    account: QianjiAccount,
    sourceCurrencyInput: string,
    sourceAmount: number,
    targetCurrencyInput: string | undefined,
    adjustment: number,
    input: CurrencyConversionInput | undefined,
    transfer: boolean,
  ): Promise<Record<string, unknown> | undefined> {
    const user = await this.loadUserWithCurrencyConfig(account);
    const sourceCurrency = normalizeCurrencySymbol(sourceCurrencyInput, "来源币种");
    const targetCurrency = targetCurrencyInput ? normalizeCurrencySymbol(targetCurrencyInput, "目标币种") : undefined;
    const configuredBaseCurrency = String(user.__baseCurrency ?? "").trim();
    if (!isCurrencySymbol(configuredBaseCurrency)) {
      if (input || (targetCurrency !== undefined && targetCurrency !== sourceCurrency)) requireBaseCurrency(user);
      return undefined;
    }
    const baseCurrency = configuredBaseCurrency;
    const isCrossCurrency = sourceCurrency !== baseCurrency || (targetCurrency !== undefined && targetCurrency !== baseCurrency);
    if (!isCrossCurrency) {
      if (input?.targetAmount !== undefined || input?.baseAmount !== undefined) {
        throw new AppError("CURRENCY_CONVERSION_NOT_NEEDED", "同本位币账单不接受目标或本位换算金额");
      }
      return undefined;
    }
    if (user.__multiCurrencyEnabled !== true) {
      throw new AppError("MULTI_CURRENCY_DISABLED", "当前钱迹账户未开启多币种，请先在钱迹 APP 开启后调用 refresh_cache 重试");
    }
    requirePositiveMoney(sourceAmount, "来源金额");
    if (input?.targetAmount !== undefined) requireNonnegativeMoney(input.targetAmount, "目标金额");
    if (input?.baseAmount !== undefined) requireNonnegativeMoney(input.baseAmount, "本位金额");
    if (input?.targetAmount !== undefined && !targetCurrency) {
      throw new AppError("TARGET_CURRENCY_REQUIRED", "没有目标资产币种时不能传 targetAmount");
    }
    if (
      targetCurrency === baseCurrency &&
      input?.targetAmount !== undefined && input.baseAmount !== undefined &&
      input.targetAmount !== input.baseAmount
    ) {
      throw new AppError("CURRENCY_CONVERSION_INCONSISTENT", "目标币种与本位币相同时，目标金额和本位金额必须相等");
    }
    const sharedTargetBaseAmount = targetCurrency === baseCurrency
      ? input?.targetAmount ?? input?.baseAmount
      : undefined;
    const needsPrice = sharedTargetBaseAmount === undefined &&
      (input?.baseAmount === undefined || (targetCurrency !== undefined && input?.targetAmount === undefined));
    const currencies = needsPrice ? await this.loadCurrencies(account, { allowStale: false }) : [];
    const price = (symbol: string): number => {
      const currency = currencies.find((item) => String(item.symbol) === symbol);
      const value = Number(currency?.baseprice);
      if (!currency || !Number.isFinite(value) || value <= 0) {
        const priceTime = Number(currency?.pricetime ?? 0);
        throw new AppError(
          "CURRENCY_PRICE_UNAVAILABLE",
          `${symbol} 缺少有效正数价格${priceTime > 0 ? `（价格时间 ${priceTime}）` : ""}`,
          502,
        );
      }
      return value;
    };
    const effectiveTargetAmount = transfer && adjustment > 0
      ? decimalSubtract(sourceAmount, adjustment)
      : !transfer && adjustment < 0
        ? decimalAdd(sourceAmount, adjustment)
        : sourceAmount;
    // APK 先用 HALF_UP 将汇率保留 10 位，再用 HALF_EVEN 将转换金额格式化为两位小数。
    const convertedAmount = (target: string): number => {
      const rate = decimalDivide(price(sourceCurrency), price(target), 10);
      return binaryRound(decimalMultiply(effectiveTargetAmount, rate), 2);
    };
    const baseAmount = sharedTargetBaseAmount ?? input?.baseAmount ?? convertedAmount(baseCurrency);
    const result: Record<string, unknown> = {
      ss: sourceCurrency,
      sv: sourceAmount,
      bs: baseCurrency,
      bv: baseAmount,
    };
    if (targetCurrency) {
      result.ts = targetCurrency;
      result.tv = sharedTargetBaseAmount ?? input?.targetAmount ?? convertedAmount(targetCurrency);
    }
    return result;
  }
}

function publicUser(user: Record<string, unknown>, nowMs: number): Record<string, unknown> {
  const vip = isVip(user, nowMs);
  const result: Record<string, unknown> = {
    id: String(user.id),
    name: String(user.name ?? ""),
    avatar: String(user.avatar ?? ""),
    registeredAt: Number(user.time ?? 0),
    vipType: vipTypeName(Number(user.viptype ?? -1)),
    vipStart: publicVipTime(user.vipstart, "生效"),
    vipEnd: publicVipTime(user.vipend, "失效"),
    isVip: vip,
    baseCurrency: requireBaseCurrency(user),
  };
  const registrationMethod = registrationMethodName(Number(user.platform ?? 0));
  if (registrationMethod) result.registrationMethod = registrationMethod;
  return result;
}

function publicVipTime(value: unknown, label: string): number | null {
  const time = Number(value ?? 0);
  if (time === -1) return null;
  if (!Number.isInteger(time) || time < 0) {
    throw new AppError("QIANJI_RESPONSE_INVALID", `钱迹 VIP ${label}时间无效`, 502);
  }
  return time;
}

function userWithConfig(
  user: Record<string, unknown>,
  config: { baseCurrency?: string; multiCurrencyEnabled?: boolean },
): Record<string, unknown> {
  return {
    ...user,
    ...(config.baseCurrency ? { __baseCurrency: config.baseCurrency } : {}),
    ...(config.multiCurrencyEnabled === undefined ? {} : { __multiCurrencyEnabled: config.multiCurrencyEnabled }),
  };
}

function requireBaseCurrency(user: Record<string, unknown>): string {
  const currency = String(user.__baseCurrency ?? "").trim();
  if (!isCurrencySymbol(currency)) {
    throw new AppError("BASE_CURRENCY_UNAVAILABLE", "无法取得当前钱迹账户的本位币，请调用 refresh_cache 后重试");
  }
  return currency;
}

function normalizeCurrencySymbol(value: string, label: string): string {
  const currency = value.trim();
  if (!isCurrencySymbol(currency)) throw new AppError("INVALID_CURRENCY", `${label}不能为空`);
  return currency;
}

/** 普通收支选择跨币种资产时，APK 将目标资产金额保存为账单主金额。 */
function storedCommonBillMoney(
  sourceStoredMoney: number,
  currency: Record<string, unknown> | undefined,
  assetCurrency: string | undefined,
): number {
  return currency && currency.ts === assetCurrency ? Number(currency.tv) : sourceStoredMoney;
}

/** 按 APK `CurrencyValues` 的编辑顺序用账单历史汇率缩放已保存换算金额。 */
function rescaleCurrencyExtra(
  conversion: Record<string, unknown>,
  nextSourceAmount: number,
  currentAdjustment: number,
  nextAdjustment: number,
  transfer: boolean,
  moneyChanged: boolean,
  adjustmentChanged: boolean,
): Record<string, unknown> {
  let sourceAmount = Number(conversion.sourceAmount);
  let baseAmount = conversion.baseAmount === undefined ? undefined : Number(conversion.baseAmount);
  let targetAmount = conversion.targetAmount === undefined ? undefined : Number(conversion.targetAmount);
  let adjustment = currentAdjustment;
  const preConvert = (money: number, fee: number): number =>
    (transfer && fee > 0) || (!transfer && fee < 0) ? decimalSubtract(money, Math.abs(fee)) : money;
  const apply = (money: number, fee: number): void => {
    const previous = preConvert(sourceAmount, adjustment);
    const next = preConvert(money, fee);
    const scale = (value: number | undefined): number | undefined =>
      value !== undefined && value > 0 && previous > 0
        ? binaryRound(decimalMultiply(decimalDivide(value, previous, 10), next), 2)
        : value;
    baseAmount = scale(baseAmount);
    targetAmount = scale(targetAmount);
    sourceAmount = money;
    adjustment = fee;
  };
  if (moneyChanged) apply(nextSourceAmount, adjustment);
  if (adjustmentChanged) apply(sourceAmount, nextAdjustment);
  return {
    ss: conversion.sourceCurrency,
    sv: nextSourceAmount,
    ...(conversion.baseCurrency ? { bs: conversion.baseCurrency, bv: baseAmount } : {}),
    ...(conversion.targetCurrency ? { ts: conversion.targetCurrency, tv: targetAmount } : {}),
  };
}

function currencyExtraToPublic(value: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!value) return undefined;
  const result: Record<string, unknown> = {
    sourceCurrency: value.ss,
    sourceAmount: value.sv,
    baseCurrency: value.bs,
    baseAmount: value.bv,
  };
  if (value.ts) {
    result.targetCurrency = value.ts;
    result.targetAmount = value.tv;
  }
  return result;
}

function statisticsRange(
  input: BillStatisticsInput,
  books: Record<string, unknown>[],
  rows: Array<{ bookid: string; time: number }>,
  nowMs: number,
): { startTime: number; endTime: number; unit: StatisticsUnit } {
  if (input.range.kind === "custom") {
    if (input.range.startTime > input.range.endTime) throw new AppError("INVALID_TIME_RANGE", "startTime 不能晚于 endTime");
    const days = (input.range.endTime + 1 - input.range.startTime) / 86_400;
    return { ...input.range, unit: days <= 365 ? "day" : "year" };
  }
  if (input.range.kind === "month") {
    const startTime = localSecond(input.range.year, input.range.month, 1);
    return {
      startTime,
      endTime: localSecond(input.range.year, input.range.month + 1, 1) - 1,
      unit: "day",
    };
  }
  if (input.range.kind === "year") {
    return {
      startTime: localSecond(input.range.year, 1, 1),
      endTime: localSecond(input.range.year + 1, 1, 1) - 1,
      unit: "month",
    };
  }
  const bookIds = new Set(books.map((book) => String(book.bookid)));
  const times = rows.filter((row) => bookIds.has(row.bookid)).map((row) => row.time);
  const endTime = Math.floor(nowMs / 1000);
  const startTime = times.length > 0 ? Math.min(...times) : endTime;
  return {
    startTime,
    endTime,
    unit: (endTime - startTime) / 86_400 <= 365 ? "month" : "year",
  };
}

type ResolvedBudgetPeriod = {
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

function budgetBookRange(book: Record<string, unknown> | undefined): string | undefined {
  if (!book || book.config === undefined || book.config === null) return undefined;
  if (typeof book.config !== "object" || Array.isArray(book.config)) {
    throw new AppError("QIANJI_RESPONSE_INVALID", "钱迹账本月份范围配置无效", 502);
  }
  const range = (book.config as Record<string, unknown>).range;
  if (range === undefined || range === null || range === "") return undefined;
  if (typeof range !== "string") throw new AppError("QIANJI_RESPONSE_INVALID", "钱迹账本月份范围配置无效", 502);
  return range;
}

function resolveBudgetPeriod(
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
  if (filter.kind !== "year") throw new AppError("INVALID_BUDGET_PERIOD", "预算期间只支持月份或年份");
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


function calculateBudget(options: {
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
  const rootDefinitions = order.map((id) => definitions.get(id)).filter((definition): definition is BudgetCategoryDefinition =>
    Boolean(definition && (!definition.parentId || !parentIds.has(definition.parentId)))
  );
  const effectiveLimit = (definition: BudgetCategoryDefinition): number => Math.max(
    definition.limit,
    (childrenByParent.get(definition.id) ?? []).reduce((total, child) => decimalAdd(total, child.limit), 0),
  );
  const totalCategoryLimit = rootDefinitions.reduce((total, definition) =>
    decimalAdd(total, effectiveLimit(definition)), 0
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
    decimalAdd(total, usage.get(definition.id)?.used ?? 0), 0
  );
  const limit = Math.max(fullLimit, totalCategoryLimit);
  const used = spendingScope === "allExpenses" ? allSpend : categorySpend;
  const remaining = decimalSubtract(limit, used);
  const totalDays = calendarDays(options.period.startTime, options.period.endTime + 1);
  const now = Math.floor(options.nowMs / 1000);
  const remainingDays = options.period.filter.kind === "month" && now >= options.period.startTime && now <= options.period.endTime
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
  if (remainingDays > 0 && limit > 0 && remaining >= 0) summary.remainingDailyAverage = remaining / remainingDays;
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

/** 将钱迹平台注册代码映射为不含联系方式的注册方式。 */
function registrationMethodName(platform: number): string | undefined {
  // APK 对 2/6 返回手机号或邮箱原文，这里只披露注册方式，避免暴露联系方式。
  return platform === 2 ? "手机号"
    : platform === 3 ? "微博"
    : platform === 5 ? "QQ"
    : platform === 6 ? "邮箱"
    : platform === 7 ? "微信"
    : platform === 10 ? "Apple ID"
    : platform === 11 ? "华为账号"
    : undefined;
}

/** 将钱迹 VIP 类型代码映射为稳定的中文名称。 */
function vipTypeName(type: number): string {
  // 名称与已审计 APK 的 User.getVipName 保持一致，未知正数代码只公开为通用 VIP。
  return type === 1 ? "试用"
    : type === 2 ? "单月VIP"
    : type === 3 ? "6个月VIP"
    : type === 4 ? "年VIP"
    : type === 100 ? "终身VIP"
    : type > 0 ? "VIP"
    : "未开通";
}

/** 根据 VIP 类型和有效期判断指定时刻是否具备 VIP 权益。 */
function isVip(user: Record<string, unknown>, nowMs: number): boolean {
  const now = Math.floor(nowMs / 1000);
  const type = Number(user.viptype ?? -1);
  const start = Number(user.vipstart ?? 0);
  const end = Number(user.vipend ?? 0);
  return type >= 1 && now >= start && now < end;
}

/** 构造远端已写入但本地无法确认时的可恢复错误。 */
function writeConfirmationFailed(detail: string): AppError {
  return new AppError(
    "WRITE_CONFIRMATION_FAILED",
    `${detail}，远端操作不会自动回滚，请调用 refresh_cache 重试同步`,
    502,
  );
}

/** 将受账号和筛选条件约束的分页状态编码为连续十六进制游标。 */
function encodeCursor(cursor: CursorPayload): string {
  return `c_${Buffer.from(JSON.stringify(cursor)).toString("hex")}`;
}

function encodeAdvancedCursor(cursor: AdvancedCursorPayload): string {
  return `c3_${Buffer.from(JSON.stringify(cursor)).toString("hex")}`;
}

/** Do not log SyntaxError.message: runtimes may include private cursor contents. */
function invalidCursor(error: unknown): AppError {
  if (error instanceof SyntaxError) console.error("账单分页游标解析失败：INVALID_CURSOR_JSON");
  return new AppError("INVALID_CURSOR", "账单分页游标无效");
}

function decodeCursorJson(cursor: string, prefix: "c_" | "c3_"): unknown {
  const encoded = cursor.slice(prefix.length);
  if (!cursor.startsWith(prefix) || cursor.length > MAX_BILL_CURSOR_LENGTH ||
      encoded.length % 2 !== 0 || !/^[0-9a-f]+$/.test(encoded)) throw new Error();
  return JSON.parse(Buffer.from(encoded, "hex").toString("utf8"));
}

function decodeAdvancedCursor(cursor: string, accountId: number): AdvancedCursorPayload {
  try {
    const value = decodeCursorJson(cursor, "c3_") as Partial<AdvancedCursorPayload>;
    if (
      value.v !== 3 ||
      value.accountId !== accountId ||
      !Number.isInteger(value.offset) || value.offset! < 0 ||
      !Number.isInteger(value.limit) || value.limit! < 1 || value.limit! > 100 ||
      !validAdvancedCursorFilters(value.filters)
    ) throw new Error();
    return { ...value, filters: normalizeAdvancedBillFilters(value.filters) } as AdvancedCursorPayload;
  } catch (error) {
    throw invalidCursor(error);
  }
}

/** 解码并完整校验分页游标，防止跨账号或非法筛选状态复用。 */
function decodeCursor(cursor: string, accountId: number): CursorPayload {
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
      (value.remarkKeyword !== undefined && (typeof value.remarkKeyword !== "string" || value.remarkKeyword.trim().length === 0 || value.remarkKeyword.length > MAX_SEARCH_KEYWORD_LENGTH)) ||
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
    optional(key, (candidate) => Array.isArray(candidate) && candidate.length >= 1 && candidate.length <= 100 && candidate.every(check));
  const id = (candidate: unknown): boolean => typeof candidate === "string" && isPositiveLongId(candidate);
  const referenceId = (candidate: unknown): boolean => typeof candidate === "string" && isOptionalPositiveLongId(candidate);
  const time = (candidate: unknown): boolean => isNonnegativeInteger(candidate);
  const money = (candidate: unknown): boolean =>
    typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0 && candidate <= MAX_MONEY;
  const text = (candidate: unknown, max: number): boolean =>
    typeof candidate === "string" && candidate.trim().length > 0 && candidate.length <= max;
  const knownType = (candidate: unknown): boolean => typeof candidate === "number" && Number.isInteger(candidate) && KNOWN_BILL_TYPES.has(candidate);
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
function hasExplicitBillFilters(input: ListBillsInput): boolean {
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

function usesAdvancedBillFilters(input: ListBillsInput): boolean {
  return input.types !== undefined || input.minMoney !== undefined || input.maxMoney !== undefined ||
    input.categoryIds !== undefined || input.includeSubcategories !== undefined || input.tagIds !== undefined ||
    input.tagMatch !== undefined || input.assetIds !== undefined || input.source !== undefined ||
    input.memberIds !== undefined || input.currency !== undefined || input.noAsset !== undefined ||
    input.noTags !== undefined || input.excludeFromIncomeExpense !== undefined ||
    input.excludeFromBudget !== undefined || input.sort !== undefined;
}

function normalizeAdvancedBillFilters(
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
  if (input.type !== undefined && input.types !== undefined) throw new AppError("INVALID_FILTER", "type 和 types 不能同时传入");
  if (input.categoryId !== undefined && input.categoryIds !== undefined) throw new AppError("INVALID_FILTER", "categoryId 和 categoryIds 不能同时传入");
  if (input.tagId !== undefined && input.tagIds !== undefined) throw new AppError("INVALID_FILTER", "tagId 和 tagIds 不能同时传入");
  if (input.assetId !== undefined && input.assetIds !== undefined) throw new AppError("INVALID_FILTER", "assetId 和 assetIds 不能同时传入");
  if (input.noAsset && (input.assetId !== undefined || input.assetIds !== undefined || input.fromAssetId !== undefined || input.targetAssetId !== undefined)) {
    throw new AppError("INVALID_FILTER", "noAsset 不能与资产 ID 筛选同时使用");
  }
  if (input.noTags && (input.tagId !== undefined || input.tagIds !== undefined)) {
    throw new AppError("INVALID_FILTER", "noTags 不能与标签 ID 筛选同时使用");
  }
  if (input.types?.some((type) => !KNOWN_BILL_TYPES.has(type))) throw new AppError("INVALID_FILTER", "types 包含未知账单类型");
  if (input.currency !== undefined && !isCurrencySymbol(input.currency)) throw new AppError("INVALID_CURRENCY", "currency 不能为空");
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

function advancedBillMatches(
  raw: Record<string, unknown>,
  row: { type: number; money: number; cateid: string | null; assetid: string },
  filters: Omit<ListBillsInput, "cursor" | "limit">,
  baseCurrency?: string,
): boolean {
  const money = billMainMoney(raw, row.money, row.type);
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
  if (filters.excludeFromIncomeExpense !== undefined && ((flag & 1) !== 0) !== filters.excludeFromIncomeExpense) return false;
  if (filters.excludeFromBudget !== undefined && ((flag & 2) !== 0) !== filters.excludeFromBudget) return false;
  return true;
}

/** 与账单列表输出一致的 APP 主金额，用于高级金额筛选和排序。 */
function billMainMoney(raw: Record<string, unknown>, storedMoney: number, type: number): number {
  const conversion = publicCurrencyConversion(raw);
  if (conversion) return Number(conversion.sourceAmount);
  return [0, 2, 3, 5].includes(type)
    ? inputBillMoney(storedMoney, billExtra(raw).transfee)
    : storedMoney;
}

function matchesBillSource(raw: Record<string, unknown>, source: number): boolean {
  const platform = Number(raw.platform ?? 0);
  if (source === 120) return platform === 120 || (platform === 1 && Number(raw.importpackid ?? 0) > 1_610_208_000);
  if (source === 2) return platform >= 2 && ![120, 121, 122].includes(platform);
  return platform === source;
}

/** 判断值是否为非负整数。 */
function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** 按 APK 兼容规则拒绝其他用户账单，报销场景要求所有者字段严格存在。 */
function requireOwnedBill(raw: Record<string, unknown>, uid: string, exact = false): void {
  const owner = publicUserId(raw.userid);
  if ((exact && owner !== uid) || (!exact && owner !== "" && owner !== uid)) {
    throw new AppError("BILL_OWNERSHIP_MISMATCH", "不能操作其他钱迹用户创建的账单", 403);
  }
}

/** 构造资源不适用于当前账号或业务上下文的错误。 */
function crossAccount(resource: "账本" | "分类" | "资产" | "标签"): AppError {
  return new AppError(
    "CROSS_ACCOUNT_RESOURCE",
    resource === "分类"
      ? "分类不属于当前钱迹账号或目标账本，或与账单类型不匹配"
      : `${resource}不属于当前钱迹账号`,
  );
}
