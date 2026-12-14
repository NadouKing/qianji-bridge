import { AppError } from "../core/errors.ts";
import { decimalSubtract, toMinorUnits } from "../core/decimal.ts";
import type { PublicBill } from "../ledger/mapper.ts";
import type { ImportConflict } from "./import.ts";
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
  unmatched: Array<{ recordId: string; merchant: string; assetId: string; reason: "no_match" }>;
  excluded: Array<{ recordId: string; reason: "zero_amount" | "closed_or_failed" }>;
  needsReview: Array<{
    recordId: string;
    candidateBillIds?: string[];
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

const EXCLUDED_STATUS = /^(交易关闭|已关闭|已撤回|交易失败|支付失败|付款失败|扣款失败|失败|已取消|订单已取消)$/;
const SUCCESS_STATUS = /^(交易成功|支付成功|付款成功|扣款成功)$/;
const REVIEW_KEYWORDS = /(退款|退回|报销|红包|转账|基金|理财|余额宝|零钱通|还款|充值)/;

/** 合计仅用于核对已有账单。未匹配的流水留给调用方逐笔分类。 */
export function reconcileRecords(
  records: Array<StatementRecord & { conflict?: ImportConflict }>,
  bills: PublicBill[],
  hints: ReconcileHints = {},
): ReconcileSummary {
  const accounts = hints.accounts ?? [];
  const aliases = hints.aliases ?? [];
  const windowSec = (hints.dateWindowDays ?? 2) * 86_400;
  const spanSec = (hints.aggregateSpanDays ?? 35) * 86_400;

  const matched: ReconcileSummary["matched"] = [];
  const needsReview: ReconcileSummary["needsReview"] = [];
  const unmatched: ReconcileSummary["unmatched"] = [];
  const excluded: ReconcileSummary["excluded"] = [];
  const excludedCountByReason: Record<string, number> = {};
  const review = (r: StatementRecord, reason: string, candidateBillIds?: string[]) => {
    needsReview.push({
      recordId: r.id, reason, dateTime: r.dateTime, merchant: r.merchant, item: r.item,
      amount: r.amount, direction: r.direction, status: r.status, paymentMethod: r.paymentMethod,
      ...(candidateBillIds ? { candidateBillIds } : {}),
    });
  };

  const seen = new Set<string>();
  const groups = new Map<string, { assetId: string; merchant: string; rows: StatementRecord[] }>();
  for (const record of records) {
    if (seen.has(record.id)) throw new AppError("DUPLICATE_STATEMENT_RECORD", "多个文件存在重复交易记录");
    seen.add(record.id);
    if (record.conflict) {
      review(record, record.conflict);
      continue;
    }
    if (EXCLUDED_STATUS.test(record.status) || record.amountMinor === 0) {
      const reason = record.amountMinor === 0 ? "zero_amount" : "closed_or_failed";
      excluded.push({ recordId: record.id, reason });
      excludedCountByReason[reason] = (excludedCountByReason[reason] ?? 0) + 1;
      continue;
    }
    if (record.direction !== "支出") {
      review(record, `direction:${record.direction}`);
      continue;
    }
    if (REVIEW_KEYWORDS.test(`${record.kind} ${record.status} ${record.merchant} ${record.item}`)) {
      review(record, "special_transaction");
      continue;
    }
    if (!SUCCESS_STATUS.test(record.status)) {
      review(record, "unconfirmed_status");
      continue;
    }
    const cards = new Set(accounts.filter(a => a.contains.trim() && record.paymentMethod.includes(a.contains))
      .map(a => a.assetId.trim()));
    const assetId = cards.size === 1 ? cards.values().next().value : undefined;
    const names = new Set(aliases.filter(a => a.source.trim() && record.merchant.includes(a.source))
      .map(a => a.target.trim()));
    const merchant = names.size ? (names.size === 1 && names.values().next().value) : record.merchant.trim();
    if (!assetId || assetId === "-1" || !merchant) {
      review(record, !merchant ? "unknown_merchant" : "unknown_account");
      continue;
    }
    const key = JSON.stringify([assetId, merchant]);
    const group = groups.get(key) ?? { assetId, merchant, rows: [] };
    group.rows.push(record);
    groups.set(key, group);
  }

  // 同卡同净额仅是候选。按分索引，避免每段合计都扫描整本账。
  type Bucket = { all: PublicBill[]; merchants: Map<string, PublicBill[]> };
  const byAsset = new Map<string, Map<number, Bucket>>();
  for (const bill of bills.toSorted((a, b) => a.time - b.time)) {
    if (!bill.assetId || (bill.type !== 0 && bill.type !== 5)) continue;
    const index = byAsset.get(bill.assetId) ?? new Map<number, Bucket>();
    const minor = toMinorUnits(decimalSubtract(bill.money, bill.discount ?? 0));
    const bucket = index.get(minor) ?? { all: [], merchants: new Map<string, PublicBill[]>() };
    const name = bill.remark.trim();
    const sameName = bucket.merchants.get(name) ?? [];
    sameName.push(bill);
    bucket.merchants.set(name, sameName);
    bucket.all.push(bill);
    index.set(minor, bucket);
    byAsset.set(bill.assetId, index);
  }

  // 二分定位时间窗，最多展示 5 个候选。判定唯一性只需要区分 0、1、多笔。
  function nearby(list: PublicBill[], time: number) {
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (list[mid]!.time < time - windowSec) lo = mid + 1;
      else hi = mid;
    }
    return list.slice(lo, lo + 5).filter(b => b.time <= time + windowSec);
  }

  for (const { assetId, merchant, rows } of groups.values()) {
    rows.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
    const index = byAsset.get(assetId);
    // 先枚举单笔和连续合计，再确认双向唯一的对应，避免先遇到的记录抢占账单。
    type Claim = { candidates: PublicBill[]; start: number; end: number; ambiguous: boolean };
    const byAmount = new Map<number, Claim>();
    const byRow = new Map<number, Claim>();
    const weak = new Map<number, Set<string>>();
    for (let end = 0; index && end < rows.length; end++) {
      let sum = 0;
      const time = rows[end]!.time;
      for (let start = end; start >= Math.max(0, end - 99); start--) {
        if (time - rows[start]!.time > spanSec) break;
        sum += rows[start]!.amountMinor;
        const bucket = index.get(sum);
        if (!bucket) continue;
        const candidates = nearby(bucket.merchants.get(merchant) ?? [], time);
        if (!candidates.length) {
          // 同卡同净额但备注不同的已有合计也需核实。弱证据不抢占精确匹配。
          const other = nearby(bucket.all, time);
          if (!other.length) continue;
          for (let i = start; i <= end; i++) {
            const ids = weak.get(i) ?? new Set<string>();
            if (ids.size >= 5) continue;
            for (const bill of other) {
              ids.add(bill.id);
              if (ids.size === 5) break;
            }
            weak.set(i, ids);
          }
          continue;
        }
        const claim = { candidates, start, end, ambiguous: candidates.length > 1 };
        // 窗口按结束时间递增。同额的首个候选还落在前一窗口时，两组争用同一笔账。
        const prior = byAmount.get(sum);
        if (prior && candidates[0]!.time <= rows[prior.end]!.time + windowSec) {
          prior.ambiguous = claim.ambiguous = true;
        }
        byAmount.set(sum, claim);
        for (let i = start; i <= end; i++) {
          const previous = byRow.get(i);
          if (previous) previous.ambiguous = claim.ambiguous = true;
          byRow.set(i, claim);
        }
      }
    }
    rows.forEach((row, i) => {
      const claim = byRow.get(i);
      if (!claim) {
        const other = weak.get(i);
        if (other) review(row, "remark_mismatch", [...other]);
        else unmatched.push({ recordId: row.id, merchant, assetId, reason: "no_match" });
      } else if (claim.ambiguous) {
        review(row, "ambiguous_match", claim.candidates.map(b => b.id));
      } else if (i === claim.start) {
        const { start, end } = claim;
        const bill = claim.candidates[0]!;
        matched.push({
          recordIds: rows.slice(start, end + 1).map(r => r.id),
          billId: bill.id, matchType: start === end ? "single" : "aggregate",
          amount: decimalSubtract(bill.money, bill.discount ?? 0), billRemark: bill.remark,
        });
      }
    });
  }
  return {
    matchedCount: matched.reduce((s, m) => s + m.recordIds.length, 0),
    unmatchedCount: unmatched.length,
    needsReviewCount: needsReview.length,
    excludedCount: excluded.length,
    matched,
    unmatched,
    excluded,
    needsReview,
    excludedCountByReason,
  };
}
