import { createHash } from "node:crypto";
import { AppError } from "./errors.ts";
import { isOptionalPositiveLongId, isParentLongId, isPositiveLongId } from "./ids.ts";
import { offsetSeconds } from "./time.ts";
import { readBillImage, uploadImage, type FetchLike } from "./attachments.ts";

const CLIENT_PROFILE = {
  clang: "zh",
  cregion: "CN",
  timezoneoffset: "28800",
  os: "1",
  osvs: "36",
  pkg: "com.mutangtech.qianji",
  vs: "1256",
  vsn: "4.5.6",
  mk: "guanwang",
  devbrand: "MCP",
  devname: "MCP",
} as const;

const REQID_SECRET = "free20170908&x_*1127";
const TOK_SECRET = "michaeljackson";

export interface SessionAuth {
  uid: string;
  utoken: string;
  devid: string;
}

export interface LoginResult {
  uid: string;
  utoken: string;
  user: Record<string, unknown>;
  books: Record<string, unknown>[];
}

export interface PullPage {
  changes: Record<string, unknown>[];
  deletes: string[];
  categories: Record<string, unknown>[];
  bookid: string;
  pageoffset: number;
  hasmore: 0 | 1;
  pagesign: string;
  lasttimes: unknown;
}

export interface SyncBillResult {
  new_ids: string[];
  update_ids: string[];
  del_ids: string[];
  conf_ids: string[];
  has_failed: boolean;
}

export interface QianjiClientOptions {
  baseUrl?: URL;
  fetch?: FetchLike;
  now?: () => number;
}

interface RawJsonNumber {
  rawJSON: string;
}

interface JsonWithRaw extends JSON {
  rawJSON(text: string): RawJsonNumber;
  isRawJSON(value: unknown): value is RawJsonNumber;
}

export function md5(value: string): string {
  return createHash("md5").update(value).digest("hex");
}

export function extractCtrlAct(path: string): { ctrl: string; act: string } {
  const parts = path.split("/").filter(Boolean);
  if (parts.length !== 2) throw new AppError("QIANJI_SIGNATURE_ERROR", "钱迹接口路径无法签名");
  return { ctrl: parts[0]!, act: parts[1]! };
}

export function createReqidv2(ctrl: string, act: string, epochMs = Date.now()): string {
  const shiftedMs = epochMs + Number(CLIENT_PROFILE.vs) + 9_081_127;
  return md5(CLIENT_PROFILE.pkg + String(shiftedMs) + ctrl + act + REQID_SECRET);
}

export function createTok(reqidv2: string, ctrl: string, act: string): string {
  return md5(reqidv2 + "1172020" + ctrl + md5(reqidv2 + TOK_SECRET) + act);
}

/** 解析 JSON，并将超出 JS 安全整数范围的 64 位长整保留为原始 JSON 数字。 */
export function parseQianjiJson(text: string): unknown {
  const json = JSON as JsonWithRaw;
  const parse = JSON.parse as unknown as (
    source: string,
    reviver: (key: string, value: unknown, context: { source?: string }) => unknown,
  ) => unknown;
  return parse(text, (_key, value, context) => {
    if (
      typeof value === "number" &&
      Number.isInteger(value) &&
      !Number.isSafeInteger(value) &&
      context.source !== undefined &&
      /^-?\d+$/.test(context.source)
    ) {
      return json.rawJSON(context.source);
    }
    return value;
  });
}

export function isRawJsonNumber(value: unknown): boolean {
  return (JSON as JsonWithRaw).isRawJSON(value);
}

/** 序列化钱迹账单同步载荷，保持 64 位长整 ID 以原始 JSON 数字输出。 */
export function stringifyQianjiPayload(payload: Record<string, unknown>): string {
  const json = JSON as JsonWithRaw;
  const bills = isRecord(payload.bills) ? payload.bills : {};
  const changes = Array.isArray(bills.changelist) ? bills.changelist : [];
  const deletes = Array.isArray(bills.dellist) ? bills.dellist : [];
  return JSON.stringify(payload, function (this: unknown, key, value: unknown) {
    const validator = changes.includes(this)
      ? key === "id"
        ? isPositiveLongId
        : ["bookid", "cateid", "assetid", "fromid", "targetid"].includes(key)
          ? isOptionalPositiveLongId
          : undefined
      : this === deletes
        ? isPositiveLongId
        : key === "billid"
          ? isPositiveLongId
          : key === "assetid"
            ? isOptionalPositiveLongId
            : undefined;
    if (!validator) return value;
    const text = typeof value === "string"
      ? value
      : typeof value === "number" && Number.isSafeInteger(value)
        ? String(value)
        : "";
    if (!validator(text)) throw new AppError("QIANJI_PAYLOAD_INVALID", `钱迹账单字段 ${key || "id"} 无效`);
    return typeof value === "string" ? json.rawJSON(value) : value;
  });
}

function stringifyIdList(ids: string[]): string {
  const json = JSON as JsonWithRaw;
  return JSON.stringify(ids.map((id) => {
    if (!isPositiveLongId(id)) throw new AppError("QIANJI_PAYLOAD_INVALID", "钱迹账单 ID 无效");
    return json.rawJSON(id);
  }));
}

/** 精简钱迹私有协议 HTTP 客户端（零业务状态、零数据库依赖）。 */
export class QianjiClient {
  private readonly baseUrl: URL;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly lastRequestMs = new Map<string, number>();

  constructor(options: QianjiClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? new URL("https://api.qianjiapp.com/");
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async login(account: string, password: string, devid: string): Promise<LoginResult> {
    const data = asRecord(await this.post("/account/login", { v: account, pwd: md5(password) }, { devid }));
    const user = isRecord(data.user) ? data.user : {};
    const uid = numericText(user.id);
    const utoken = typeof data.token === "string" ? data.token : "";
    if (!uid || !utoken) {
      throw new AppError("QIANJI_RESPONSE_INVALID", "钱迹登录响应缺少 uid 或 token");
    }
    return {
      uid,
      utoken,
      user: { ...user, id: uid },
      books: data.books === undefined ? [] : asRecordArray(data.books).map(normalizeBook),
    };
  }

  async initialize(session: SessionAuth): Promise<{ user: Record<string, unknown>; books: Record<string, unknown>[]; baseCurrency: string }> {
    const data = asRecord(await this.authPost(session, "/client/init", {
      v: 0,
      vvmark: 0,
      newinstall: 0,
      upgradealert: 0,
    }));
    const user = asRecord(data.userinfo);
    const config = isRecord(data.userconfigs) ? data.userconfigs : {};
    const baseCurrency = typeof config.basecur === "string" && config.basecur.trim() ? config.basecur.trim() : "CNY";
    return {
      user: { ...user, id: opaqueIdText(user.id, "用户") },
      books: data.books === undefined ? [] : asRecordArray(data.books).map(normalizeBook),
      baseCurrency,
    };
  }

  async listBooks(session: SessionAuth, includeHidden = true): Promise<Record<string, unknown>[]> {
    const data = asRecord(await this.authPost(session, "/book/list", { t: includeHidden ? -1 : 1 }));
    return asRecordArray(data.list).map(normalizeBook);
  }

  async listAssets(session: SessionAuth, includeHidden = true): Promise<Record<string, unknown>[]> {
    const statuses = includeHidden ? [0, 2] : [0];
    const responses = await Promise.all(
      statuses.map(async (status) => asRecord(await this.authPost(session, "/asset/list", { status }))),
    );
    const groups = new Map(
      responses.flatMap((res) => (res.groups === undefined ? [] : asRecordArray(res.groups))).map((g, i) => [
        opaqueIdText(g.groupid, "资产组"),
        { name: String(g.name ?? ""), order: i },
      ]),
    );
    const assets = responses.flatMap((res) => asRecordArray(res.list)).map((asset) => {
      const groupid = opaqueIdText(asset.groupid ?? -1, "资产组");
      const group = groups.get(groupid);
      return {
        ...asset,
        id: positiveIdText(asset.id, "资产"),
        groupid,
        ...(group ? { groupName: group.name, groupOrder: group.order } : {}),
      };
    });
    return [...new Map(assets.map((asset) => [asset.id, asset])).values()];
  }

  async listCategories(session: SessionAuth, bookId: string, type: -1 | 0 | 1 = -1): Promise<Record<string, unknown>[]> {
    const data = asRecord(await this.authPost(session, "/category/listv2", { bookid: bookId, t: type }));
    return asRecordArray(data.list).map(normalizeCategory);
  }

  async listTags(session: SessionAuth, status: -1 | 1 | 2 = -1): Promise<Record<string, unknown>[]> {
    const data = asRecord(await this.authPost(session, "/tag/list", { status, lasttime: 0 }, true));
    return asRecordArray(data.list).flatMap((group) => {
      const groupId = group.id === undefined || group.id === null || group.id === "" ? "" : opaqueIdText(group.id, "标签组");
      const groupName = String(group.name ?? "");
      return asRecordArray(group.tags).map((tag) => ({
        ...tag,
        id: opaqueIdText(tag.id, "标签"),
        groupId,
        groupName,
      }));
    });
  }

  async listRepeatTasks(session: SessionAuth): Promise<Record<string, unknown>[]> {
    const data = asRecord(await this.authPost(session, "/repeat_task/list", { page: 0 }));
    return asRecordArray(data.list).map(normalizeRepeatTask);
  }

  async pullBills(
    session: SessionAuth,
    req: { bookid: string; pageoffset: number; pagesign: string; lasttimes?: unknown },
  ): Promise<PullPage> {
    const body: Record<string, string | number> = {
      bookid: req.bookid,
      pageoffset: req.pageoffset,
      pagesign: req.pagesign,
    };
    if (req.lasttimes !== undefined) body.lasttimes = JSON.stringify(req.lasttimes);
    const data = asRecord(await this.authPost(session, "/syncv2/pull", body, true));
    const hasmore = Number(data.hasmore);
    const pageoffset = Number(data.pageoffset);
    if ((hasmore !== 0 && hasmore !== 1) || !Number.isInteger(pageoffset) || pageoffset < 0 || typeof data.pagesign !== "string") {
      throw new AppError("SYNC_CURSOR_INVALID", "钱迹同步游标无效");
    }
    return {
      changes: asRecordArray(data.changes).map(normalizeBillIds),
      deletes: asArray(data.deletes).map((id) => positiveIdText(id, "账单")),
      categories: data.categories === undefined ? [] : asRecordArray(data.categories).map(normalizeCategory),
      bookid: optionalPositiveIdText(data.bookid, "账本"),
      pageoffset,
      hasmore,
      pagesign: data.pagesign,
      lasttimes: data.lasttimes,
    };
  }

  async syncBills(session: SessionAuth, payload: Record<string, unknown>): Promise<SyncBillResult> {
    const data = asRecord(await this.authPost(session, "/bill/syncall", { v: stringifyQianjiPayload(payload) }, true));
    const bill = asRecord(asRecord(data.sync_result).bill);
    return {
      new_ids: asArray(bill.new_ids).map((id) => positiveIdText(id, "新建账单")),
      update_ids: asArray(bill.update_ids).map((id) => positiveIdText(id, "修改账单")),
      del_ids: asArray(bill.del_ids).map((id) => positiveIdText(id, "删除账单")),
      conf_ids: asArray(bill.conf_ids).map((id) => positiveIdText(id, "冲突账单")),
      has_failed: bill.has_failed === true || bill.has_failed === 1,
    };
  }

  async refundBill(session: SessionAuth, sourceBillId: string, payload: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    const data = asRecord(await this.authPost(session, "/bill/refund2", {
      did: sourceBillId,
      v: stringifyQianjiPayload(payload),
    }));
    return asRecordArray(data.list).map(normalizeBillIds);
  }

  async reimburseBills(
    session: SessionAuth,
    input: {
      allocations: Record<string, { money: number }>;
      assetId?: string;
      time?: number;
      remark?: string;
      tagIds?: string[];
    },
  ): Promise<{ bills: Record<string, unknown>[] }> {
    const body: Record<string, string | number> = { v: stringifyQianjiPayload(input.allocations) };
    if (input.assetId && input.assetId !== "-1") body.did = input.assetId;
    if (input.time !== undefined) body.bxtime = input.time;
    if (input.remark) body.remark = input.remark;
    if (input.tagIds?.length) body.tags = JSON.stringify(input.tagIds);
    const data = asRecord(await this.authPost(session, "/baoxiao/baoxiao", body));
    return { bills: data.bills === undefined ? [] : asRecordArray(data.bills).map(normalizeBillIds) };
  }

  async upgradeReimbursement(session: SessionAuth): Promise<void> {
    const data = await this.authPost(session, "/baoxiao/upgradev2", {});
    const val = isRecord(data) && Object.keys(data).length === 1 && "v" in data ? data.v : data;
    if (val !== 1) throw new AppError("QIANJI_RESPONSE_INVALID", "钱迹新版报销迁移未返回成功状态");
  }

  async cancelReimbursement(session: SessionAuth, sourceBillIds: string[]): Promise<void> {
    await this.authPost(session, "/baoxiao/cancelbaoxiao", { v: stringifyIdList(sourceBillIds) });
  }

  async uploadBillImage(session: SessionAuth, bytes: Buffer) {
    const data = asRecord(await this.authPost(session, "/common/uploadtoken", { dt: 1 }));
    if (typeof data.v !== "string" || data.v.length < 10 || data.v.length > 10_000) {
      throw new AppError("UPLOAD_TOKEN_INVALID", "上传令牌响应无效");
    }
    return uploadImage(this.fetchImpl, session.uid, bytes, data.v);
  }

  async readBillImage(imageUrl: string) {
    return readBillImage(this.fetchImpl, imageUrl);
  }

  private async authPost(
    session: SessionAuth,
    path: string,
    body: Record<string, string | number>,
    htoken = false,
  ): Promise<unknown> {
    return this.post(path, { uid: session.uid, ...body, fr: session.uid }, {
      devid: session.devid,
      utoken: session.utoken,
      htoken,
    });
  }

  private async post(
    path: string,
    body: Record<string, string | number>,
    auth: { devid: string; utoken?: string; htoken?: boolean },
  ): Promise<unknown> {
    const { ctrl, act } = extractCtrlAct(path);
    const route = `${ctrl}/${act}`;
    const now = this.now();
    const requestMs = Math.max(now, (this.lastRequestMs.get(route) ?? now - 1) + 1);
    this.lastRequestMs.set(route, requestMs);
    const reqidv2 = createReqidv2(ctrl, act, requestMs);

    const headers = new Headers({
      ...CLIENT_PROFILE,
      timezoneoffset: String(offsetSeconds(now / 1000)),
      ctrl,
      act,
      reqidv2,
      tok: createTok(reqidv2, ctrl, act),
      devid: auth.devid,
      "content-type": "application/x-www-form-urlencoded",
    });
    if (auth.utoken) headers.set("utoken", auth.utoken);
    if (auth.htoken) headers.set("htoken", "1");

    const url = new URL(path, this.baseUrl);
    const encoded = new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])).toString();
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: encoded,
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new AppError("QIANJI_HTTP_ERROR", "无法连接钱迹服务");
    }

    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new AppError("QIANJI_RESPONSE_INVALID", "读取钱迹响应失败");
    }

    if (response.status === 401 || response.status === 403) {
      throw new AppError(path === "/account/login" ? "QIANJI_LOGIN_REJECTED" : "QIANJI_TOKEN_INVALID", "钱迹认证失败或已失效");
    }
    if (!response.ok) throw new AppError("QIANJI_HTTP_ERROR", `钱迹服务 HTTP 错误（${response.status}）`);

    let envelope: { ec?: number; em?: unknown; data?: unknown };
    try {
      envelope = asRecord(parseQianjiJson(text)) as { ec?: number; em?: unknown; data?: unknown };
    } catch {
      throw new AppError("QIANJI_RESPONSE_INVALID", "钱迹响应不是有效 JSON");
    }

    if (envelope.ec !== 200) {
      const hint = extractErrorHint(envelope.em).toLowerCase();
      if (path === "/account/login") {
        throw new AppError("QIANJI_LOGIN_REJECTED", `钱迹登录失败（ec=${envelope.ec}）`);
      }
      if (/utoken|token|登录|过期/.test(hint)) {
        throw new AppError("QIANJI_TOKEN_INVALID", "钱迹登录状态已失效");
      }
      if (/\btok\b|sign|签名/.test(hint)) {
        throw new AppError("QIANJI_SIGNATURE_REJECTED", "钱迹请求签名被拒绝");
      }
      if (path.startsWith("/baoxiao/") && /升级.*公测版本|报销.*升级/.test(hint)) {
        throw new AppError("QIANJI_REIMBURSEMENT_UPGRADE_REQUIRED", "钱迹账号尚未迁移到新版报销");
      }
      throw new AppError("QIANJI_BUSINESS_ERROR", `钱迹业务错误（ec=${envelope.ec}）`);
    }
    return envelope.data;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new AppError("QIANJI_RESPONSE_INVALID", "钱迹返回了非对象数据");
  return value;
}

function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new AppError("QIANJI_RESPONSE_INVALID", "钱迹返回了非列表数据");
  return value;
}

function asRecordArray(value: unknown): Record<string, unknown>[] {
  return asArray(value).map(asRecord);
}

function extractErrorHint(em: unknown): string {
  if (typeof em !== "string") return "";
  try {
    const parsed = JSON.parse(em);
    if (isRecord(parsed) && typeof parsed.msg === "string") return parsed.msg;
  } catch { /* 可能是纯文本 */ }
  return em;
}

function numericText(value: unknown): string {
  const json = JSON as JsonWithRaw;
  if (json.isRawJSON(value)) return value.rawJSON;
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function positiveIdText(value: unknown, label: string): string {
  const text = numericText(value);
  if (!isPositiveLongId(text)) throw new AppError("QIANJI_RESPONSE_INVALID", `钱迹返回了无效${label} ID`);
  return text;
}

function optionalPositiveIdText(value: unknown, label: string): string {
  const text = numericText(value);
  if (!isOptionalPositiveLongId(text)) throw new AppError("QIANJI_RESPONSE_INVALID", `钱迹返回了无效${label} ID`);
  return text;
}

function parentIdText(value: unknown, label: string): string {
  const text = numericText(value);
  if (!isParentLongId(text)) throw new AppError("QIANJI_RESPONSE_INVALID", `钱迹返回了无效${label} ID`);
  return text;
}

function opaqueIdText(value: unknown, label: string): string {
  const text = numericText(value);
  if (!text) throw new AppError("QIANJI_RESPONSE_INVALID", `钱迹返回了无效${label} ID`);
  return text;
}

function normalizeBook(book: Record<string, unknown>): Record<string, unknown> {
  return { ...book, bookid: optionalPositiveIdText(book.bookid, "账本") };
}

function normalizeCategory(category: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = {
    ...category,
    id: positiveIdText(category.id ?? category.cateid, "分类"),
    parentid: parentIdText(category.parentid ?? -1, "父分类"),
  };
  if (category.bookid !== undefined && category.bookid !== null) {
    normalized.bookid = optionalPositiveIdText(category.bookid, "账本");
  }
  if (category.sublist !== undefined && category.sublist !== null) {
    normalized.sublist = asRecordArray(category.sublist).map((child) => ({
      ...child,
      id: positiveIdText(child.id ?? child.cateid, "分类"),
      parentid: parentIdText(child.parentid ?? normalized.id, "父分类"),
    }));
  }
  return normalized;
}

function normalizeRepeatTask(raw: Record<string, unknown>): Record<string, unknown> {
  const data = { ...asRecord(raw.data) };
  for (const key of ["bookid", "cateid", "fromid", "targetid"]) {
    if (!(key in data)) continue;
    if (data[key] === null) { delete data[key]; continue; }
    data[key] = parentIdText(data[key], `周期任务.${key}`);
  }
  return { ...raw, id: positiveIdText(raw.id, "周期任务"), data };
}

function normalizeBillIds(bill: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = {
    ...bill,
    id: positiveIdText(bill.id, "账单"),
    bookid: optionalPositiveIdText(bill.bookid, "账本"),
  };
  if (bill.cateid !== undefined && bill.cateid !== null) normalized.cateid = optionalPositiveIdText(bill.cateid, "分类");
  for (const field of ["assetid", "fromid", "targetid"] as const) {
    if (bill[field] !== undefined && bill[field] !== null) normalized[field] = optionalPositiveIdText(bill[field], field);
  }
  if (isRecord(bill.extra)) {
    const extra = { ...bill.extra };
    if (Array.isArray(extra.tags)) extra.tags = extra.tags.map((t) => opaqueIdText(t, "标签"));
    for (const field of ["refundsid", "bxsid"] as const) {
      if (extra[field] !== undefined && extra[field] !== null) extra[field] = positiveIdText(extra[field], "关联账单");
    }
    normalized.extra = extra;
  }
  return normalized;
}
