import { z } from "zod";
import { decimalAdd, decimalSubtract, requireMoney, toMinorUnits } from "../core/decimal.ts";
import { AppError } from "../core/errors.ts";
import { fingerprint } from "../core/fingerprint.ts";
import { normalizeBookId, normalizeCategoryId } from "../core/ids.ts";
import type { LedgerEngine } from "../ledger/engine.ts";
import { billFingerprint, cachedRawBill, toPublicBill, type PublicBill } from "../ledger/mapper.ts";
import { operationHash } from "../ledger/write.ts";
import { selectBills } from "../ledger/query.ts";
import { mergeStatements } from "./import.ts";
import type { ParsedStatement } from "./parser.ts";
import { reconcileRecords, type ReconcileHints } from "./reconcile.ts";

const windowDays = 2;
const windowSeconds = windowDays * 86400;
interface Scope { bookId: string; startTime?: number; endTime?: number }

export async function reconcile(engine: LedgerEngine, files: ParsedStatement[], scope: Scope,
  hints: Pick<ReconcileHints, "accounts" | "aliases">, save = false) {
  const merged = mergeStatements(files, scope);
  const evidence = {
    bookId: normalizeBookId(scope.bookId),
    startTime: scope.startTime === undefined ? undefined : scope.startTime - windowSeconds,
    endTime: scope.endTime === undefined ? undefined : scope.endTime + windowSeconds,
  };
  const bills = await engine.matchingBills({ ...evidence, refresh: true });
  const summary = reconcileRecords(merged.records, bills, { ...hints, dateWindowDays: windowDays });
  const byId = new Map(bills.map(bill => [bill.id, bill]));
  const review = {
    scope, evidence, ledgerHash: fingerprint(bills), ledgerBillCount: bills.length,
    inRangeCount: merged.records.length, ...merged, ...summary,
    matchedEvidence: summary.matched.map(({ billId }) => ({ billId, hash: billFingerprint(byId.get(billId)!) })),
  };
  const destinations = [...summary.matched.flatMap(m => m.recordIds),
    ...[...summary.excluded, ...summary.unmatched, ...summary.needsReview].map(r => r.recordId)];
  const unique = new Set(destinations);
  if (unique.size !== destinations.length || unique.size !== merged.records.length ||
      merged.records.some(r => !unique.has(r.id)) ||
      merged.inputCount !== merged.outOfRangeCount + merged.duplicateCount + merged.conflictRows + unique.size) {
    throw new AppError("INVALID_COVERAGE", "流水去向不完整或有重复");
  }
  return { ...review, ...(save ? { reviewId: engine.store.saveSnapshot("review", review) } : {}) };
}

type Review = Awaited<ReturnType<typeof reconcile>>;
const text = z.string().trim().min(1);
const decisions = z.strictObject({
  entries: z.array(z.strictObject({ recordId: text, categoryId: text, remark: text, split: text.optional() })),
});
export const planSchema = () => z.toJSONSchema(decisions);
interface Group {
  recordIds: string[];
  bill: { type: 0; bookId: string; categoryId: string; assetId: string; remark: string; money: number; time: number };
}

function buildPlan(review: Review, reviewId: string, input: unknown, bills: PublicBill[]) {
  const parsed = decisions.safeParse(input);
  if (!parsed.success) throw new AppError("INVALID_INPUT", "请用 schema plan 核对分类参数");
  const eligible = new Map(review.unmatched.map(item => [item.recordId, item]));
  const records = new Map(review.records.map(r => [r.id, r]));
  const grouped = new Map<string, Group>();
  let plannedMinor = 0;
  for (const { recordId, remark, categoryId, split } of parsed.data.entries) {
    const record = records.get(recordId);
    const match = eligible.get(recordId);
    if (!record || !match || record.conflict || !eligible.delete(recordId)) {
      throw new AppError("NOT_ELIGIBLE", "仅可选择本轮未匹配的普通支出，每条流水限用一次");
    }
    normalizeCategoryId(categoryId);
    const { assetId } = match;
    const key = JSON.stringify([assetId, categoryId, remark, split]);
    const group: Group = grouped.get(key) ?? {
      recordIds: [], bill: { type: 0, bookId: review.scope.bookId, categoryId, assetId, remark, money: 0, time: record.time },
    };
    group.recordIds.push(recordId);
    group.bill.time = Math.max(group.bill.time, record.time);
    group.bill.money = requireMoney(decimalAdd(group.bill.money, record.amount), "合计金额");
    plannedMinor += record.amountMinor;
    grouped.set(key, group);
  }
  const groups = [...grouped.values()];
  if (!Number.isSafeInteger(plannedMinor) || groups.reduce((s, g) => s + toMinorUnits(g.bill.money), 0) !== plannedMinor) {
    throw new AppError("INVALID_TOTAL", "方案合计与原始流水不符");
  }
  // 最终分组可能和导入时的商户、连续段不同，包括超过预匹配长度的合计。
  for (const { bill } of groups) {
    if (bills.some(b => (b.type === 0 || b.type === 5) && b.assetId === bill.assetId &&
        Math.abs(b.time - bill.time) <= windowSeconds && decimalSubtract(b.money, b.discount ?? 0) === bill.money)) {
      throw new AppError("POSSIBLE_DUPLICATE", "合计后出现同卡同额的已有账单，请核对组成或拆分");
    }
  }
  const pending = [...review.needsReview.map(r => r.recordId), ...eligible.keys()];
  const coverage = {
    input: review.inputCount, outside: review.outOfRangeCount, duplicates: review.duplicateCount,
    conflictRows: review.conflictRows, unique: review.inRangeCount, matched: review.matchedCount,
    excluded: review.excludedCount, planned: parsed.data.entries.length, plannedMinor, pending: pending.length,
  };
  if (coverage.unique !== coverage.matched + coverage.excluded + coverage.planned + coverage.pending) {
    throw new AppError("INVALID_COVERAGE", "方案未覆盖全部流水");
  }
  return { reviewId, groups, pending, coverage };
}

type Plan = ReturnType<typeof buildPlan>;
function readReview(engine: LedgerEngine, reviewId: string) {
  return engine.store.getSnapshot(reviewId, "review").data as Review;
}

async function checkCatalog(engine: LedgerEngine, bookId: string, groups: Group[]) {
  const ctx = await engine.getContext({ bookId, refresh: true });
  const assets = new Set(ctx.assets.filter(a => a.currency === "CNY").map(a => a.id));
  const categories = new Set(ctx.categories.flatMap(c => [c, ...c.children]).filter(c => c.type === 0).map(c => c.id));
  if (!ctx.books.some(b => b.bookId === bookId) ||
      groups.some(({ bill }) => !assets.has(bill.assetId) || !categories.has(bill.categoryId))) {
    throw new AppError("INVALID_CATALOG", "请核实可见账本、有效人民币支付账户和支出分类");
  }
}

export async function plan(engine: LedgerEngine, reviewId: string, input: unknown) {
  const review = readReview(engine, reviewId);
  const bills = selectBills(engine.store, review.evidence);
  if (fingerprint(bills) !== review.ledgerHash) throw new AppError("REVIEW_STALE", "账目已变，请重新核对");
  const proposal = buildPlan(review, reviewId, input, bills);
  await checkCatalog(engine, review.scope.bookId, proposal.groups);
  const planId = engine.store.saveSnapshot("plan", proposal);
  return { planId, requestId: requestId(planId), ...proposal };
}

const requestId = (id: string) => "statement-" + id;

export function show(engine: LedgerEngine, id?: string) {
  if (!id) return { saved: engine.store.recentSnapshots() };
  const { kind, data } = engine.store.getSnapshot(id);
  return kind === "review" ? { reviewId: id, ...data as Review } : { planId: id, requestId: requestId(id), ...data as Plan };
}

function operation(proposal: Plan, review: Review) {
  return {
    bills: proposal.groups.map(g => g.bill),
    guard: {
      evidence: review.evidence, ledgerHash: review.ledgerHash, sources: proposal.groups.flatMap(g => g.recordIds),
    },
  };
}

export async function apply(engine: LedgerEngine, id: string, confirmed: boolean) {
  if (!confirmed) throw new AppError("CONFIRM_REQUIRED", "仅在授权后对已核实方案加 --confirm");
  const proposal = engine.store.getSnapshot(id, "plan").data as Plan;
  const review = readReview(engine, proposal.reviewId);
  if (!proposal.groups.length) throw new AppError("EMPTY_PLAN", "本方案无新增项目，直接使用 verify 核对");
  await checkCatalog(engine, review.scope.bookId, proposal.groups);
  const { bills, guard } = operation(proposal, review);
  return engine.createBills(bills, { requestId: requestId(id), guard });
}

export async function verify(engine: LedgerEngine, id: string) {
  const proposal = engine.store.getSnapshot(id, "plan").data as Plan;
  const review = readReview(engine, proposal.reviewId);
  await engine.sync();
  const current = (billId: string) => {
    const row = engine.store.getBill(billId);
    return row && toPublicBill(cachedRawBill(row));
  };
  const changedMatches = review.matchedEvidence.filter(({ billId, hash }) => {
    const bill = current(billId);
    return !bill || billFingerprint(bill) !== hash;
  }).map(m => m.billId);
  const { bills, guard } = operation(proposal, review);
  const saved = engine.store.getReceipt(requestId(id));
  if (saved && (saved.tool !== "create_bills" || saved.argsHash !== operationHash("create_bills", { bills }, guard))) {
    throw new AppError("REQUEST_ID_CONFLICT", "该回执不属于此记账方案");
  }
  const receipt = engine.getOperationStatus(requestId(id));
  const created: PublicBill[] = receipt.state === "confirmed" ? receipt.result?.bills ?? [] : [];
  const changes = created.flatMap((expected, index) => {
    const actual = current(expected.id);
    if (actual && billFingerprint(actual) === billFingerprint(expected)) return [];
    return [{ billId: expected.id, recordIds: proposal.groups[index]?.recordIds, expected, actual }];
  });
  const createdIds = new Set(created.map(b => b.id));
  const remaining = selectBills(engine.store, review.evidence).filter(b => !createdIds.has(b.id));
  const rangeChanged = fingerprint(remaining) !== review.ledgerHash;
  const verified = !changedMatches.length && !changes.length && (proposal.groups.length === 0 ||
    (receipt.state === "confirmed" && created.length === proposal.groups.length));
  return { planId: id, requestId: requestId(id), state: proposal.groups.length ? receipt.state : "noWrites",
    verified, rangeChanged, complete: verified && !rangeChanged && !proposal.pending.length, coverage: proposal.coverage,
    pending: proposal.pending, changedMatches, changes, createdIds: [...createdIds] };
}
