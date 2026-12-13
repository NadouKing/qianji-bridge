import { Temporal } from "@js-temporal/polyfill";
import { AppError } from "./errors.ts";

export const DEFAULT_TIME_ZONE = "Asia/Shanghai";

export function localTime(epochSeconds: number, zone = DEFAULT_TIME_ZONE) {
  return Temporal.Instant.fromEpochMilliseconds(Math.floor(epochSeconds * 1000)).toZonedDateTimeISO(zone);
}

export function offsetSeconds(epochSeconds: number, zone = DEFAULT_TIME_ZONE): number {
  return localTime(epochSeconds, zone).offsetNanoseconds / 1e9;
}

export function localDate(epochSeconds: number, zone = DEFAULT_TIME_ZONE): string {
  return localTime(epochSeconds, zone).toPlainDate().toString();
}

export function localDateTime(epochSeconds: number, zone = DEFAULT_TIME_ZONE): string {
  const dt = localTime(epochSeconds, zone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${dt.year}-${pad(dt.month)}-${pad(dt.day)} ${pad(dt.hour)}:${pad(dt.minute)}:${pad(dt.second)}`;
}

/** 解析 YYYY-MM-DD 为 Asia/Shanghai 当日零点或 23:59:59 的 Unix 秒。 */
export function parseDayBoundary(dateText: string, endOfDay = false, zone = DEFAULT_TIME_ZONE): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText)) {
    throw new AppError("INVALID_DATE", "日期格式必须为 YYYY-MM-DD");
  }
  try {
    const plain = Temporal.PlainDate.from(dateText);
    const start = plain.toZonedDateTime(zone).epochMilliseconds / 1000;
    if (!endOfDay) return start;
    const nextStart = plain.add({ days: 1 }).toZonedDateTime(zone).epochMilliseconds / 1000;
    return nextStart - 1;
  } catch {
    throw new AppError("INVALID_DATE", `无效日期：${dateText}`);
  }
}

export function localSecond(year: number, month: number, day: number, zone = DEFAULT_TIME_ZONE): number {
  const date = Temporal.PlainDate.from({ year, month: 1, day: 1 })
    .add({ months: month - 1 })
    .add({ days: day - 1 });
  return date.toZonedDateTime(zone).epochMilliseconds / 1000;
}
