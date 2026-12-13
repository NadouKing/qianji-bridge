import { decimalRound, decimalSubtract, toMinorUnits } from "../core/decimal.ts";
import { localDateTime } from "../core/time.ts";
import type { PublicBill } from "../ledger/mapper.ts";
import type { StatementRecord } from "./parser.ts";

export interface AccountHint {
  contains: string;
  assetId: string;
}

export interface AliasHint {
  source: string;
  target: string;
}

export interface ReconcileHints {
  accounts?: AccountHint[];
  aliases?: AliasHint[];
  dateWindowDays?: number;
  aggregateSpanDays?: number;
}

export interface ReconcileSummary {
  matchedCount: number;
  unmatchedCount: number;
  needsReviewCount: number;
  excludedCount: number;
  matched: Array<{
    recordIds: string[];
    billId: string;
    matchType: "single" | "aggregate";
    amount: number;
    billRemark: string;
  }>;
  suggestedGroups: Array<{
    merchant: string;
    assetId: string | null;
    recordCount: number;
    totalAmount: number;
    lastTime: number;
    lastDateTime: string;
    recordIds: string[];
    items: string[];
  }>;
  needsReview: Array<{
    recordId: string;
    reason: string;
    dateTime: string;
    merchant: string;
    item: string;
    amount: number;
    direction: string;
    status: string;
    paymentMethod: string;
  }>;
  excludedCountByReason: Record<string, number>;
}

const EXCLUDED_STATUS = /(交易关闭|已关闭|已撤回|失败|未支付)/;
const REVIEW_KEYWORDS = /(退款|退回|报销|红包|转账|基金|理财|余额宝|零钱通|还款|充值)/;

/** 将解析后的微信/支付宝流水与钱迹账单做只读预匹配，并按同备注+同卡预归组。 */
export function reconcileRecords(
  records: StatementRecord[],
  bills: PublicBill[],
  hints: ReconcileHints = {},
): ReconcileSummary {
  const accounts = hints.accounts ?? [];
  const aliases = hints.aliases ?? [];
  const windowSec = (hints.dateWindowDays ?? 2) * 86_400;
  const spanSec = (hints.aggregateSpanDays ?? 35) * 86_400;

  const resolveAssetId = (method: string): string | null => {
    if (!method) return null;
    const hits = new Set(accounts.filter((a) => method.includes(a.contains)).map((a) => a.assetId));
    return hits.size === 1 ? [...hits][0]! : null;
  };

  const normalizeName = (merchant: string): string => {
    for (const a of aliases) {
      if (merchant === a.source || merchant.includes(a.source)) return a.target;
    }
    return merchant;
  };

  const expenseBills = bills
    .filter((b) => b.type === 0 || b.type === 5)
    .map((b) => ({
      bill: b,
      netMinor: toMinorUnits(decimalSubtract(b.money, b.discount ?? 0)),
      used: false,
    }));

  const matched: ReconcileSummary["matched"] = [];
  const needsReview: ReconcileSummary["needsReview"] = [];
  const excludedCountByReason: Record<string, number> = {};
  const normalCandidates: Array<{ record: StatementRecord; assetId: string | null; merchant: string }> = [];

  for (const record of records) {
    if (EXCLUDED_STATUS.test(record.status) || record.amountMinor === 0) {
      const reason = record.amountMinor === 0 ? "zero_amount" : "closed_or_failed";
      excludedCountByReason[reason] = (excludedCountByReason[reason] ?? 0) + 1;
      continue;
    }
    if (
      record.direction !== "支出" ||
      REVIEW_KEYWORDS.test(`${record.kind} ${record.status} ${record.merchant} ${record.item}`)
    ) {
      needsReview.push({
        recordId: record.id,
        reason: record.direction !== "支出" ? `direction:${record.direction}` : "special_transaction",
        dateTime: record.dateTime,
        merchant: record.merchant,
        item: record.item,
        amount: record.amount,
        direction: record.direction,
        status: record.status,
        paymentMethod: record.paymentMethod,
      });
      continue;
    }
    normalCandidates.push({
      record,
      assetId: resolveAssetId(record.paymentMethod),
      merchant: normalizeName(record.merchant),
    });
  }

  // 1. 单笔精确匹配（同账户、同净额、时间窗口内；优先备注相符）
  const unmatchedAfterSingle: typeof normalCandidates = [];
  for (const item of normalCandidates) {
    const candidates = expenseBills.filter((b) =>
      !b.used &&
      b.netMinor === item.record.amountMinor &&
      Math.abs(b.bill.time - item.record.time) <= windowSec &&
      (item.assetId === null || b.bill.assetId === item.assetId),
    );
    const exactName = candidates.find((c) =>
      c.bill.remark.includes(item.merchant) || item.merchant.includes(c.bill.remark),
    );
    const chosen = exactName ?? (candidates.length === 1 ? candidates[0] : undefined);
    if (chosen) {
      chosen.used = true;
      matched.push({
        recordIds: [item.record.id],
        billId: chosen.bill.id,
        matchType: "single",
        amount: item.record.amount,
        billRemark: chosen.bill.remark,
      });
    } else {
      unmatchedAfterSingle.push(item);
    }
  }

  // 2. 同账户 + 同规范商户的连续合计匹配（跨微信/支付宝同一底卡也可命中）
  const byGroup = new Map<string, typeof normalCandidates>();
  for (const item of unmatchedAfterSingle) {
    const key = `${item.assetId ?? "unknown"}::${item.merchant}`;
    const list = byGroup.get(key) ?? [];
    list.push(item);
    byGroup.set(key, list);
  }

  const matchedRecordIds = new Set<string>();
  for (const items of byGroup.values()) {
    items.sort((a, b) => a.record.time - b.record.time);
    for (let start = 0; start < items.length; start++) {
      if (matchedRecordIds.has(items[start]!.record.id)) continue;
      let sumMinor = 0;
      for (let end = start; end < Math.min(items.length, start + 100); end++) {
        if (matchedRecordIds.has(items[end]!.record.id)) break;
        if (items[end]!.record.time - items[start]!.record.time > spanSec) break;
        sumMinor += items[end]!.record.amountMinor;
        if (end === start) continue;
        const last = items[end]!;
        const billMatch = expenseBills.find((b) =>
          !b.used &&
          b.netMinor === sumMinor &&
          Math.abs(b.bill.time - last.record.time) <= windowSec &&
          (last.assetId === null || b.bill.assetId === last.assetId) &&
          (b.bill.remark.includes(last.merchant) || last.merchant.includes(b.bill.remark)),
        );
        if (billMatch) {
          billMatch.used = true;
          const slice = items.slice(start, end + 1);
          for (const s of slice) matchedRecordIds.add(s.record.id);
          matched.push({
            recordIds: slice.map((s) => s.record.id),
            billId: billMatch.bill.id,
            matchType: "aggregate",
            amount: decimalRound(sumMinor / 100, 2),
            billRemark: billMatch.bill.remark,
          });
          break;
        }
      }
    }
  }

  // 3. 剩余未匹配项按 (规范备注, 底层支付账户) 预归组，给出建议合并草稿
  const draftGroups = new Map<string, typeof normalCandidates>();
  let unmatchedCount = 0;
  for (const item of unmatchedAfterSingle) {
    if (matchedRecordIds.has(item.record.id)) continue;
    unmatchedCount++;
    const key = `${item.assetId ?? "unknown"}::${item.merchant}`;
    const list = draftGroups.get(key) ?? [];
    list.push(item);
    draftGroups.set(key, list);
  }

  const suggestedGroups = [...draftGroups.values()]
    .map((group) => {
      group.sort((a, b) => a.record.time - b.record.time);
      const totalMinor = group.reduce((s, g) => s + g.record.amountMinor, 0);
      const last = group[group.length - 1]!;
      return {
        merchant: last.merchant,
        assetId: last.assetId,
        recordCount: group.length,
        totalAmount: decimalRound(totalMinor / 100, 2),
        lastTime: last.record.time,
        lastDateTime: localDateTime(last.record.time),
        recordIds: group.map((g) => g.record.id),
        items: [...new Set(group.map((g) => g.record.item).filter(Boolean))].slice(0, 5),
      };
    })
    .sort((a, b) => b.lastTime - a.lastTime);

  const excludedCount = Object.values(excludedCountByReason).reduce((s, n) => s + n, 0);
  return {
    matchedCount: matched.reduce((s, m) => s + m.recordIds.length, 0),
    unmatchedCount,
    needsReviewCount: needsReview.length,
    excludedCount,
    matched,
    suggestedGroups,
    needsReview,
    excludedCountByReason,
  };
}
