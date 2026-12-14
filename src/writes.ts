import { z } from "zod";
import { AppError } from "./core/errors.ts";
import type { LedgerEngine, WriteOptions } from "./ledger/engine.ts";

const text = z.string().trim().min(1);
const id = z.string().regex(/^[1-9]\d*$/);
const money = z.number().positive();
const adjustment = z.number().nonnegative().optional();
const common = {
  money, time: z.int().optional(), remark: z.string().optional(), tagIds: z.array(text).optional(),
};
const flags = {
  bookId: text, discount: adjustment,
  excludeFromIncomeExpense: z.boolean().optional(), excludeFromBudget: z.boolean().optional(),
};
const refund = z.strictObject({ ...common, assetId: text.nullable().optional() });
const bill = refund.extend({ ...flags, categoryId: id, reimbursable: z.boolean().optional() });
const transfer = z.strictObject({
  ...common, ...flags, fee: adjustment, fromAssetId: id, targetAssetId: id, creditRepayment: z.boolean().optional(),
});
const nonempty = (patch: object) => Object.keys(patch).length > 0;
// 清单请求 ID 仅供 apply 使用，避免与直接写入的回执混淆。
const request = { requestId: text.regex(/^(?!statement-[a-f0-9]{64}$)/) };
const guard = {
  ...request,
  expectedBills: z.array(z.strictObject({ billId: id, hash: z.string().regex(/^[a-f0-9]{64}$/) })).min(1),
};
const sourceBillIds = z.array(id).min(1);

const operations = {
  create_bills: z.strictObject({ ...request, bills: z.array(bill.extend({ type: z.literal([0, 1]) })).min(1) }),
  update_bills: z.strictObject({ ...guard, updates: z.array(z.strictObject({
    billId: id, patch: bill.partial().refine(nonempty),
  })).min(1) }),
  delete_bills: z.strictObject({ ...guard, deletions: z.array(z.strictObject({
    billId: id, cascadeRelatedBills: z.boolean().optional(),
  })).min(1) }),
  create_transfer: z.strictObject({ ...request, transfer }),
  update_transfer: z.strictObject({ ...guard, billId: id, patch: transfer.partial().refine(nonempty) }),
  create_refund: z.strictObject({ ...guard, refund: refund.extend({ sourceBillId: id }) }),
  update_refund: z.strictObject({ ...guard, refundBillId: id, patch: refund.partial().refine(nonempty) }),
  delete_refund: z.strictObject({ ...guard, refundBillId: id }),
  reimburse_bills: z.strictObject({ ...guard, reimbursement: refund.extend({
    sourceBillIds, confirmReimbursementUpgrade: z.boolean().optional(),
  }) }),
  delete_reimbursement: z.strictObject({ ...guard, reimbursementBillId: id }),
  cancel_reimbursements: z.strictObject({ ...guard, sourceBillIds }),
  upload_bill_image: z.strictObject({ ...request, imageBase64: text }),
  set_bill_images: z.strictObject({ ...guard, billId: id, mode: z.enum(["append", "replace"]),
    uploadRequestIds: z.array(text).min(1).max(6) }),
};

type Operation = keyof typeof operations;
function operation(name: string): Operation {
  if (!Object.hasOwn(operations, name)) throw new AppError("INVALID_OPERATION", "未知写入操作，请先运行 schema");
  return name as Operation;
}

export function schema(name?: string) {
  return name ? z.toJSONSchema(operations[operation(name)]) : Object.keys(operations);
}

export function write(engine: LedgerEngine, name: string, payload: unknown) {
  const op = operation(name);
  const parse = <K extends Operation>(key: K): z.infer<typeof operations[K]> => {
    const result = operations[key].safeParse(payload);
    if (!result.success) throw new AppError("INVALID_INPUT", "请检查参数", {
      fields: result.error.issues.map(i => ({ path: i.path, code: i.code })),
    });
    return result.data as z.infer<typeof operations[K]>;
  };
  function lock(args: Required<WriteOptions>, ...ids: string[]) {
    const covered = new Set(args.expectedBills.map(item => item.billId));
    if (ids.some(id => !covered.has(id)) || covered.size !== args.expectedBills.length) {
      throw new AppError("INVALID_FINGERPRINT", "每笔目标账单都需要唯一的最新指纹");
    }
    return { requestId: args.requestId, expectedBills: args.expectedBills };
  }
  switch (op) {
    case "create_bills": {
      const a = parse(op);
      return engine.createBills(a.bills, { requestId: a.requestId });
    }
    case "update_bills": {
      const a = parse(op);
      return engine.updateBills(a.updates, lock(a, ...a.updates.map(u => u.billId)));
    }
    case "delete_bills": {
      const a = parse(op);
      return engine.deleteBills(a.deletions, lock(a, ...a.deletions.map(d => d.billId)));
    }
    case "create_transfer": {
      const a = parse(op);
      return engine.createTransfer(a.transfer, { requestId: a.requestId });
    }
    case "update_transfer": {
      const a = parse(op);
      return engine.updateTransfer(a.billId, a.patch, lock(a, a.billId));
    }
    case "create_refund": {
      const a = parse(op);
      return engine.createRefund(a.refund, lock(a, a.refund.sourceBillId));
    }
    case "update_refund": {
      const a = parse(op);
      return engine.updateRefund(a.refundBillId, a.patch, lock(a, a.refundBillId));
    }
    case "delete_refund": {
      const a = parse(op);
      return engine.deleteRefund(a.refundBillId, lock(a, a.refundBillId));
    }
    case "reimburse_bills": {
      const a = parse(op);
      return engine.reimburseBills(a.reimbursement, lock(a, ...a.reimbursement.sourceBillIds));
    }
    case "delete_reimbursement": {
      const a = parse(op);
      return engine.deleteReimbursement(a.reimbursementBillId, lock(a, a.reimbursementBillId));
    }
    case "cancel_reimbursements": {
      const a = parse(op);
      return engine.cancelReimbursements(a.sourceBillIds, lock(a, ...a.sourceBillIds));
    }
    case "upload_bill_image": {
      const a = parse(op);
      return engine.uploadBillImage(a.imageBase64, { requestId: a.requestId });
    }
    case "set_bill_images": {
      const a = parse(op);
      return engine.setBillImages({ billId: a.billId, mode: a.mode, uploadRequestIds: a.uploadRequestIds }, lock(a, a.billId));
    }
  }
}
