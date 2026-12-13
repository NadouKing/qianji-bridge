import { decimalAdd, decimalSubtract, requireMoney } from "../core/decimal.ts";
import { AppError } from "../core/errors.ts";
import { fingerprint } from "../core/fingerprint.ts";
import { isOptionalPositiveLongId, isPositiveLongId } from "../core/ids.ts";
import { isRawJsonNumber, parseQianjiJson } from "../core/protocol.ts";
import { localDateTime } from "../core/time.ts";
import type { BillRow } from "./store.ts";

export const DISPLAY_FIELDS = ["category", "fromact", "targetact", "paytype", "bookname"] as const;

export interface PublicBill {
  id: string;
  bookId: string;
  time: number;
  dateTime: string;
  type: number;
  money: number;
  discount?: number;
  fee?: number;
  remark: string;
  categoryId: string | null;
  assetId: string | null;
  fromId?: string;
  targetId?: string;
  tagIds: string[];
  imageUrls: string[];
  excludeFromIncomeExpense?: boolean;
  excludeFromBudget?: boolean;
  refundBillIds?: string[];
  refundSourceBillId?: string;
  reimbursementBillIds?: string[];
  reimbursementSourceBillId?: string;
  refundRelationUnavailable?: boolean;
  createTime?: number;
  updateTime?: number;
}

export function billExtra(raw: Record<string, unknown>): Record<string, unknown> {
  return raw.extra && typeof raw.extra === "object" && !Array.isArray(raw.extra)
    ? raw.extra as Record<string, unknown>
    : {};
}

export function cachedRawBill(row: BillRow): Record<string, unknown> {
  const raw = parseQianjiJson(row.rawJson) as Record<string, unknown>;
  raw.remark ??= row.remark;
  raw.assetid ??= row.assetid;
  return raw;
}

export function tagIdsFrom(raw: Record<string, unknown>): string[] {
  const tags = billExtra(raw).tags;
  return Array.isArray(tags) ? tags.map((t) => String(t)) : [];
}

/** 将主输入金额与手续费/优惠转换为钱迹单一有符号字段 `transfee`。 */
export function billAdjustment(money: number, fee: number, discount: number): number {
  requireMoney(money, "账单金额");
  requireMoney(fee, "手续费", true);
  requireMoney(discount, "优惠金额", true);
  if (fee > 0 && discount > 0) throw new AppError("INVALID_BILL_ADJUSTMENT", "手续费和优惠不能同时大于 0");
  if (fee > money) throw new AppError("INVALID_BILL_ADJUSTMENT", "手续费不能大于账单金额");
  if (discount > money) throw new AppError("INVALID_BILL_ADJUSTMENT", "优惠不能大于账单金额");
  return fee > 0 ? fee : -discount;
}

/** 主金额 -> 钱迹存储金额。 */
export function storedBillMoney(inputMoney: number, adjustment: number): number {
  return decimalSubtract(inputMoney, Math.abs(adjustment));
}

/** 钱迹存储金额 -> 主金额。 */
export function inputBillMoney(rawMoney: unknown, adjustment: unknown): number {
  const money = Number(rawMoney);
  const adj = adjustment === undefined || adjustment === null ? 0 : Number(adjustment);
  if (!Number.isFinite(money) || money < 0 || !Number.isFinite(adj)) {
    throw new AppError("QIANJI_RESPONSE_INVALID", "账单金额或手续费字段无效");
  }
  return decimalAdd(money, Math.abs(adj));
}

export function publicMoney(raw: Record<string, unknown>): number {
  const type = Number(raw.type);
  const stored = Number(raw.money);
  return [0, 2, 3, 5].includes(type) ? inputBillMoney(stored, billExtra(raw).transfee) : stored;
}

export function resolveBillFlag(
  currentFlag: unknown,
  patch: { excludeFromIncomeExpense?: boolean; excludeFromBudget?: boolean },
): 0 | 1 | 2 | 3 {
  const cur = [0, 1, 2, 3].includes(Number(currentFlag)) ? Number(currentFlag) : 0;
  const exIE = patch.excludeFromIncomeExpense ?? ((cur & 1) !== 0);
  const exBudget = patch.excludeFromBudget ?? ((cur & 2) !== 0);
  return ((exIE ? 1 : 0) | (exBudget ? 2 : 0)) as 0 | 1 | 2 | 3;
}

export function relationshipMap(value: unknown): Map<string, number> {
  if (value === undefined || value === null) return new Map();
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new AppError("QIANJI_RESPONSE_INVALID", "账单关联金额映射无效");
  }
  return new Map(Object.entries(value).map(([id, amount]) => {
    const num = Number(amount);
    if (!isPositiveLongId(id) || !Number.isFinite(num) || num < 0) {
      throw new AppError("QIANJI_RESPONSE_INVALID", "账单关联金额无效");
    }
    return [id, num];
  }));
}

export function hasLegacyRefundMarker(extra: Record<string, unknown>): boolean {
  const id = isRawJsonNumber(extra.refundid) ? JSON.stringify(extra.refundid) : String(extra.refundid ?? "");
  return !["", "-1", "0"].includes(id);
}

export function refundRelationshipMap(raw: Record<string, unknown>): Map<string, number> {
  const extra = billExtra(raw);
  const current = relationshipMap(extra.rfds);
  if (current.size === 0 && hasLegacyRefundMarker(extra)) {
    throw new AppError("LEGACY_REFUND_RELATION", "此账单仅含旧版退款标记，请先在钱迹 App 核实");
  }
  return current;
}

export function reimbursementRelationshipMap(raw: Record<string, unknown>): Map<string, number> {
  return relationshipMap(billExtra(raw).bxs);
}

export function relationshipTotal(map: Map<string, number>): number {
  return [...map.values()].reduce((sum, n) => decimalAdd(sum, n), 0);
}

export function billImageUrls(images: unknown): string[] {
  if (images === undefined || images === null) return [];
  if (!Array.isArray(images)) return [];
  return images
    .filter((key): key is string => typeof key === "string" && key.trim().length > 0)
    .map((key) => `https://billimg.qianjiapp.com/${encodeURIComponent(key)}${key.endsWith("_hg") ? "!huge" : "!webporigin"}`);
}

export function toPublicBill(raw: Record<string, unknown>): PublicBill {
  const type = Number(raw.type);
  const time = Number(raw.time);
  const extra = billExtra(raw);
  const bill: PublicBill = {
    id: String(raw.id),
    bookId: String(raw.bookid ?? "-1"),
    time,
    dateTime: localDateTime(time),
    type,
    money: publicMoney(raw),
    remark: String(raw.remark ?? ""),
    categoryId: raw.cateid === undefined || raw.cateid === null || String(raw.cateid) === "-1" ? null : String(raw.cateid),
    assetId: raw.assetid === undefined || raw.assetid === null || String(raw.assetid) === "-1" ? null : String(raw.assetid),
    tagIds: tagIdsFrom(raw),
    imageUrls: billImageUrls(raw.images),
  };

  if (raw.fromid !== undefined && raw.fromid !== null && String(raw.fromid) !== "-1") bill.fromId = String(raw.fromid);
  if (raw.targetid !== undefined && raw.targetid !== null && String(raw.targetid) !== "-1") bill.targetId = String(raw.targetid);

  if ([0, 2, 3, 5].includes(type)) {
    const adj = Number(extra.transfee ?? 0);
    bill.discount = adj < 0 ? Math.abs(adj) : 0;
    if ([2, 3].includes(type)) bill.fee = adj > 0 ? adj : 0;
  }

  const flag = Number(extra.flag ?? 0);
  if ([0, 1, 2, 3].includes(flag)) {
    bill.excludeFromIncomeExpense = (flag & 1) !== 0;
    bill.excludeFromBudget = (flag & 2) !== 0;
  }

  const refunds = relationshipMap(extra.rfds);
  if (refunds.size === 0 && hasLegacyRefundMarker(extra)) bill.refundRelationUnavailable = true;
  if (refunds.size > 0) bill.refundBillIds = [...refunds.keys()];

  const reimbs = reimbursementRelationshipMap(raw);
  if (reimbs.size > 0) bill.reimbursementBillIds = [...reimbs.keys()];

  if (extra.refundsid !== undefined && extra.refundsid !== null && isOptionalPositiveLongId(String(extra.refundsid))) {
    bill.refundSourceBillId = String(extra.refundsid);
  }
  if (extra.bxsid !== undefined && extra.bxsid !== null && isOptionalPositiveLongId(String(extra.bxsid))) {
    bill.reimbursementSourceBillId = String(extra.bxsid);
  }

  if (raw.createtime !== undefined && raw.createtime !== null) bill.createTime = Number(raw.createtime);
  if (raw.updatetime !== undefined && raw.updatetime !== null) bill.updateTime = Number(raw.updatetime);
  return bill;
}

/** 计算公开账单的确定性防覆盖指纹。 */
export function billFingerprint(bill: PublicBill): string {
  return fingerprint(bill);
}

export function toPublicBook(book: Record<string, unknown>) {
  return {
    bookId: String(book.bookid),
    name: String(book.name ?? ""),
    visible: Number(book.visible ?? 1) === 1,
  };
}

export function toPublicAsset(asset: Record<string, unknown>, includeBalances: boolean) {
  return {
    id: String(asset.id),
    name: String(asset.name ?? ""),
    type: Number(asset.type ?? 0),
    subtype: Number(asset.stype ?? 0),
    status: Number(asset.status ?? 0),
    groupName: typeof asset.groupName === "string" ? asset.groupName : undefined,
    currency: String(asset.currency ?? "").trim() || "CNY",
    ...(includeBalances ? { balance: Number(asset.money ?? 0) } : {}),
  };
}

export function toPublicCategory(cat: Record<string, unknown>) {
  const mapOne = (c: Record<string, unknown>) => ({
    id: String(c.id ?? c.cateid),
    name: String(c.name ?? ""),
    type: Number(c.type ?? c.t ?? -1),
    parentId: String(c.parentid ?? "-1"),
  });
  const children = Array.isArray(cat.sublist)
    ? cat.sublist.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object").map(mapOne)
    : [];
  return { ...mapOne(cat), children };
}

export function toPublicTag(tag: Record<string, unknown>) {
  return {
    id: String(tag.id),
    name: String(tag.name ?? ""),
    groupId: String(tag.groupId ?? ""),
    groupName: String(tag.groupName ?? ""),
    status: Number(tag.status ?? 1),
  };
}

export function toPublicRepeatTask(task: Record<string, unknown>) {
  const data = task.data && typeof task.data === "object" && !Array.isArray(task.data)
    ? task.data as Record<string, unknown>
    : {};
  return {
    id: String(task.id),
    name: String(task.name ?? data.remark ?? ""),
    enabled: Number(task.status ?? 0) === 1,
    repeatType: Number(task.repeattype ?? 0),
    nextTime: task.nexttime !== undefined ? Number(task.nexttime) : undefined,
    bookId: data.bookid !== undefined ? String(data.bookid) : undefined,
    money: data.money !== undefined ? Number(data.money) : undefined,
    fromId: data.fromid !== undefined ? String(data.fromid) : undefined,
    targetId: data.targetid !== undefined ? String(data.targetid) : undefined,
    remark: String(data.remark ?? ""),
  };
}
