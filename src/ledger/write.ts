import { AppError, toErrorPayload } from "../core/errors.ts";
import { fingerprint } from "../core/fingerprint.ts";
import { isPositiveLongId, normalizeBillId } from "../core/ids.ts";
import type { SessionAuth, SyncBillResult } from "../core/protocol.ts";
import {
  billExtra, billFingerprint, cachedRawBill, refundRelationshipMap,
  reimbursementRelationshipMap, toPublicBill, type PublicBill,
} from "./mapper.ts";
import { selectBills } from "./query.ts";
import type { LedgerStore } from "./store.ts";
import type { LedgerSync } from "./sync.ts";

export const isReimbursementBillType = (type: number) => type === 15 || type === 21;

export interface ExpectedBill {
  billId: string;
  hash: string;
}

export interface StatementGuard {
  evidence: { bookId: string; startTime?: number; endTime?: number };
  ledgerHash: string;
  sources: string[];
}

export function operationHash(tool: string, args: Record<string, unknown>, guard?: StatementGuard) {
  const { confirmReimbursementUpgrade: _confirmation, ...params } = args;
  return fingerprint({ tool, args: params, ...(guard ? { guard } : {}) });
}

export interface WriteOptions {
  requestId?: string;
  expectedBills?: ExpectedBill[];
}

/** 所有写入共用同一条互斥、指纹、回执和回读路径。 */
export class LedgerWriter {
  private readonly syncer: LedgerSync;
  private readonly store: LedgerStore;

  constructor(syncer: LedgerSync) {
    this.syncer = syncer;
    this.store = syncer.store;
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

  async deleteAndVerify(session: SessionAuth, ids: string[]) {
    const deleted = new Set(ids);
    const parents = new Set<string>();
    for (const id of ids) {
      const row = this.store.getBill(id);
      if (!row || (row.type !== 20 && !isReimbursementBillType(row.type))) continue;
      const extra = billExtra(cachedRawBill(row));
      const source = String(row.type === 20 ? extra.refundsid : extra.bxsid);
      if (isPositiveLongId(source) && !deleted.has(source)) parents.add(source);
    }
    const result = await this.syncer.client.syncBills(session, { bills: { dellist: ids } });
    assertSyncSucceeded(result, ids, "delete");
    await this.syncer.readBack(session);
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

  async runWrite<T extends Record<string, unknown>>(
    requestId: string | undefined,
    tool: string,
    args: Record<string, unknown>,
    expectedBills: ExpectedBill[] | undefined,
    action: (session: SessionAuth) => Promise<T>,
    guard?: StatementGuard,
  ): Promise<T & { requestId: string; replayed?: boolean }> {
    if (!requestId?.trim()) throw new AppError("REQUEST_ID_REQUIRED", "写入必须提供非空 requestId");
    return this.store.exclusive(async () => {
      const now = () => Math.floor(this.syncer.now() / 1000);
      const resume = tool === "reimburse_bills" && args.confirmReimbursementUpgrade === true;
      const argsHash = operationHash(tool, args, guard);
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
      const session = await this.syncer.prepareWrite();
      for (const item of expectedBills ?? []) {
        const row = this.store.getBill(normalizeBillId(item.billId));
        if (!row || billFingerprint(toPublicBill(cachedRawBill(row))) !== item.hash) {
          throw new AppError("BILL_CHANGED", `账单 ${item.billId} 已变化或不存在，请刷新重新核对`);
        }
      }
      // 锁内以刚同步的快照检查新增、删除和修改，避免预览后另一个客户端已记账。
      if (guard && fingerprint(selectBills(this.store, guard.evidence)) !== guard.ledgerHash) {
        throw new AppError("REVIEW_STALE", "核对范围内账目已变化，请重新核对");
      }
      if (!this.store.claimReceipt(requestId, tool, argsHash, now(), resume, guard?.sources)) {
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

  async syncChanges(session: SessionAuth, changelist: Record<string, unknown>[], kind: "create" | "update") {
    const result = await this.syncer.client.syncBills(session, { bills: { changelist } });
    assertSyncSucceeded(result, changelist.map((raw) => String(raw.id)), kind);
    await this.syncer.readBack(session);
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
