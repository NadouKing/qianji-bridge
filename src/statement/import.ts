import { AppError } from "../core/errors.ts";
import { fingerprint } from "../core/fingerprint.ts";
import type { ParsedStatement, StatementRecord } from "./parser.ts";

type SourceRecord = StatementRecord & { fileIndex: number };
export type ImportConflict = "order_conflict" | "ambiguous_identity";
export interface ImportedRecord extends SourceRecord {
  conflict?: ImportConflict;
  variants?: SourceRecord[];
}

export interface MergedStatements {
  inputCount: number;
  outOfRangeCount: number;
  duplicateCount: number;
  conflictCount: number;
  conflictRows: number;
  records: ImportedRecord[];
  duplicates: Array<{ recordId: string; fileIndex: number; sourceRow: number }>;
  conflicts: Array<{ recordId: string; reason: ImportConflict }>;
}

// 重叠导出中同一订单所在文件和行号可能改变，其他字段变化均需核实。
function contentHash({ fileIndex: _file, sourceRow: _row, ...content }: SourceRecord) {
  return fingerprint(content);
}

/** 仅处理区间内流水。区间外的同一订单若发生变化，仅作为冲突证据。 */
export function mergeStatements(
  files: readonly ParsedStatement[],
  range: { startTime?: number; endTime?: number } = {},
): MergedStatements {
  const { startTime = -Infinity, endTime = Infinity } = range;
  if (startTime > endTime) throw new AppError("INVALID_DATE", "起始时间晚于结束时间");
  const inRange = (r: StatementRecord) => r.time >= startTime && r.time <= endTime;
  const orders = new Map<string, SourceRecord[]>();
  let inputCount = 0, outOfRangeCount = 0, conflictRows = 0;
  for (const [index, file] of files.entries()) {
    for (const row of file.records) {
      inputCount++;
      if (!inRange(row)) outOfRangeCount++;
      const list = orders.get(row.id) ?? [];
      list.push({ ...row, fileIndex: index + 1 });
      orders.set(row.id, list);
    }
  }

  const records: ImportedRecord[] = [];
  const duplicates: MergedStatements["duplicates"] = [];
  const conflicts: MergedStatements["conflicts"] = [];
  for (const rows of orders.values()) {
    const primary = rows.find(inRange);
    if (!primary) continue;
    const others = rows.filter(row => row !== primary);
    let conflict: ImportConflict | undefined;
    if (!primary.orderId) conflict = "ambiguous_identity";
    else if (others.length) {
      const hash = contentHash(primary);
      if (others.some(row => contentHash(row) !== hash)) conflict = "order_conflict";
    }
    if (conflict) {
      conflictRows += others.filter(inRange).length;
      conflicts.push({ recordId: primary.id, reason: conflict });
      records.push({ ...primary, conflict, variants: others });
    } else {
      for (const { id, fileIndex, sourceRow } of others) duplicates.push({ recordId: id, fileIndex, sourceRow });
      records.push(primary);
    }
  }
  return {
    inputCount, outOfRangeCount, duplicateCount: duplicates.length, conflictCount: conflicts.length,
    conflictRows, records, duplicates, conflicts,
  };
}
