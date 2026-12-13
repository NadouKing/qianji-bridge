import { randomInt } from "node:crypto";
import { AppError } from "./errors.ts";

const POSITIVE_JAVA_LONG_SOURCE = [
  "[1-9]\\d{0,17}",
  "[1-8]\\d{18}",
  "9[01]\\d{17}",
  "92[01]\\d{16}",
  "922[0-2]\\d{15}",
  "9223[0-2]\\d{14}",
  "92233[0-6]\\d{13}",
  "922337[01]\\d{12}",
  "92233720[0-2]\\d{10}",
  "922337203[0-5]\\d{9}",
  "9223372036[0-7]\\d{8}",
  "92233720368[0-4]\\d{7}",
  "922337203685[0-3]\\d{6}",
  "9223372036854[0-6]\\d{5}",
  "92233720368547[0-6]\\d{4}",
  "922337203685477[0-4]\\d{3}",
  "9223372036854775[0-7]\\d{2}",
  "922337203685477580[0-7]",
].join("|");

export const POSITIVE_ID_PATTERN = new RegExp(`^(?:${POSITIVE_JAVA_LONG_SOURCE})$`);
export const OPTIONAL_POSITIVE_ID_PATTERN = new RegExp(`^(?:-1|${POSITIVE_JAVA_LONG_SOURCE})$`);
export const PARENT_ID_PATTERN = new RegExp(`^(?:-1|0|${POSITIVE_JAVA_LONG_SOURCE})$`);

export function isPositiveLongId(value: string): boolean {
  return POSITIVE_ID_PATTERN.test(value);
}

export function isOptionalPositiveLongId(value: string): boolean {
  return value === "-1" || isPositiveLongId(value);
}

export function isParentLongId(value: string): boolean {
  return value === "-1" || value === "0" || isPositiveLongId(value);
}

/** 生成钱迹约定的 64 位客户端账单 ID（十进制字符串，保持无损精度）。 */
export function createBillId(epochMs = Date.now()): string {
  return (BigInt(epochMs) * 1_000_000n + BigInt(randomInt(100_000, 200_000))).toString();
}

export function normalizeBillId(value: string): string {
  if (!isPositiveLongId(value)) throw new AppError("INVALID_BILL_ID", "账单 ID 无效");
  return value;
}

export function normalizeBookId(value: string): string {
  if (!isOptionalPositiveLongId(value)) throw new AppError("INVALID_BOOK_ID", "账本 ID 无效");
  return value;
}

export function normalizeCategoryId(value: string): string {
  if (!isPositiveLongId(value)) throw new AppError("INVALID_CATEGORY_ID", "分类 ID 无效");
  return value;
}

export function normalizeAssetId(value: string | null | undefined, required = false): string {
  if (value === null || value === undefined) {
    if (required) throw new AppError("INVALID_ASSET_ID", "必须指定资产 ID");
    return "-1";
  }
  const ok = required ? isPositiveLongId(value) : isOptionalPositiveLongId(value);
  if (!ok) throw new AppError("INVALID_ASSET_ID", "资产 ID 无效");
  return value;
}

export function normalizeTagId(value: string): string {
  if (!value || value.length > 64) throw new AppError("INVALID_TAG_ID", "标签 ID 无效");
  return value;
}
