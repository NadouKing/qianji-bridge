import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname, posix } from "node:path";
import { decimalRound } from "../core/decimal.ts";
import { AppError } from "../core/errors.ts";
import { localDateTime } from "../core/time.ts";
import { listZipEntries, MAX_STATEMENT_BYTES, readZipEntry } from "./zip.ts";

export interface StatementRecord {
  id: string;
  source: "wechat" | "alipay";
  sourceRow: number;
  orderId: string;
  time: number;
  dateTime: string;
  merchant: string;
  item: string;
  direction: string;
  amountMinor: number;
  amount: number;
  currency: "CNY";
  paymentMethod: string;
  status: string;
  kind: string;
  note: string;
}

export interface ParsedStatement {
  version: 1;
  source: "wechat" | "alipay";
  recordCount: number;
  records: StatementRecord[];
}

type TableRow = [rowNumber: number, values: string[]];

/** 解析微信 .xlsx、支付宝 .csv 或 .zip（含加密 ZIP，纯内存解密不落盘）。 */
export async function parseStatementFile(
  filePath: string,
  options: { password?: string; passwordEnv?: string } = {},
): Promise<ParsedStatement> {
  const info = await stat(filePath);
  if (info.size > MAX_STATEMENT_BYTES) {
    throw new AppError("FILE_TOO_LARGE", "账单文件超过 64 MiB 限制");
  }
  const password = resolveZipPassword(options);
  const bytes = new Uint8Array(await readFile(filePath));
  return parseStatementBytes(bytes, extname(filePath).toLowerCase(), password);
}

export function parseStatementBytes(
  bytes: Uint8Array,
  extension: string,
  password?: string,
): ParsedStatement {
  if (bytes.length > MAX_STATEMENT_BYTES) {
    throw new AppError("FILE_TOO_LARGE", "账单文件超过 64 MiB 限制");
  }
  const ext = extension.toLowerCase();
  let tables: TableRow[][];
  if (ext === ".csv") {
    tables = [parseCsvRows(bytes)];
  } else if (ext === ".xlsx") {
    tables = parseXlsxTables(bytes);
  } else if (ext === ".zip") {
    tables = parseZipTables(bytes, password);
  } else {
    throw new AppError("UNSUPPORTED_STATEMENT_FORMAT", "仅支持 .xlsx、.csv 与 .zip 账单文件");
  }
  return extractRecords(tables);
}

function resolveZipPassword(options: { password?: string; passwordEnv?: string }): string | undefined {
  if (options.password) return options.password;
  if (options.passwordEnv) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.passwordEnv)) {
      throw new AppError("INVALID_ENV_NAME", "passwordEnv 环境变量名无效");
    }
    const val = process.env[options.passwordEnv];
    if (!val) throw new AppError("ZIP_PASSWORD_REQUIRED", `环境变量 ${options.passwordEnv} 未设置`);
    return val;
  }
  return process.env.BILL_ZIP_PASSWORD || undefined;
}

function parseZipTables(bytes: Uint8Array, password?: string): TableRow[][] {
  const entries = listZipEntries(bytes).filter((entry) => {
    if (entry.isDir) return false;
    const normalized = entry.name.replaceAll("\\", "/");
    const parts = normalized.split("/");
    if (parts.some((p) => p === "__MACOSX" || p.startsWith("._"))) return false;
    const ext = posix.extname(normalized).toLowerCase();
    return ext === ".csv" || ext === ".xlsx";
  });
  if (entries.length !== 1) {
    throw new AppError("INVALID_ZIP", `ZIP 中应恰好包含 1 个 .csv 或 .xlsx 账单文件，实际找到 ${entries.length} 个`);
  }
  const member = entries[0]!;
  const inner = readZipEntry(bytes, member, { password, budget: { bytes: 0 } });
  const ext = posix.extname(member.name.replaceAll("\\", "/")).toLowerCase();
  return ext === ".csv" ? [parseCsvRows(inner)] : parseXlsxTables(inner);
}

/** 支持 UTF-8 / GB18030、引号内逗号与换行的 RFC 4180 CSV 解析器。 */
function parseCsvRows(bytes: Uint8Array): TableRow[] {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder("gb18030").decode(bytes);
  }
  if (text.startsWith("\ufeff")) text = text.slice(1);

  const rows: TableRow[] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let rowNum = 1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push([rowNum++, row]);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push([rowNum++, row]);
  }
  return rows;
}

/** 纯内存轻量 XLSX 解析器（处理共享字符串、富文本、去除注音 rPh、自定义 sheet 路径）。 */
function parseXlsxTables(bytes: Uint8Array): TableRow[][] {
  const entries = listZipEntries(bytes);
  const byName = new Map(entries.map((e) => [e.name, e]));
  const budget = { bytes: 0 };
  const readText = (name: string): string | null => {
    const entry = byName.get(name);
    if (!entry) return null;
    return new TextDecoder("utf-8").decode(readZipEntry(bytes, entry, { budget }));
  };

  const sharedStrings: string[] = [];
  const sstXml = readText("xl/sharedStrings.xml");
  if (sstXml) {
    for (const siMatch of sstXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      // 去除 Excel 注音 <rPh> 节点，只保留真实可见文本。
      const cleaned = siMatch[1]!.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, "");
      let combined = "";
      for (const tMatch of cleaned.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
        combined += decodeXmlEntities(tMatch[1]!);
      }
      sharedStrings.push(combined);
    }
  }

  const relsXml = readText("xl/_rels/workbook.xml.rels");
  const wbXml = readText("xl/workbook.xml");
  if (!relsXml || !wbXml) throw new AppError("INVALID_XLSX", "XLSX 缺少工作簿结构文件");

  const rels = new Map<string, string>();
  for (const m of relsXml.matchAll(/<Relationship\b([^>]+?)\/?>/g)) {
    const attrs = parseXmlAttrs(m[1]!);
    if (attrs.Id && attrs.Target) rels.set(attrs.Id, attrs.Target);
  }

  const tables: TableRow[][] = [];
  for (const m of wbXml.matchAll(/<sheet\b([^>]+?)\/?>/g)) {
    const attrs = parseXmlAttrs(m[1]!);
    const rid = attrs["r:id"] ?? attrs.id;
    const target = rid ? rels.get(rid) : undefined;
    if (!target) continue;
    const sheetPath = target.startsWith("/") ? target.slice(1) : posix.normalize(`xl/${target}`);
    const sheetXml = readText(sheetPath);
    if (!sheetXml) continue;
    tables.push(parseWorksheetXml(sheetXml, sharedStrings));
  }
  return tables;
}

function parseWorksheetXml(xml: string, sharedStrings: string[]): TableRow[] {
  const rows: TableRow[] = [];
  let nextRowNum = 1;
  for (const rowMatch of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
    const rowAttrs = parseXmlAttrs(rowMatch[1]!);
    const rowNum = rowAttrs.r ? Number(rowAttrs.r) : nextRowNum;
    nextRowNum = rowNum + 1;
    const cells = new Map<number, string>();
    let nextCol = 1;

    for (const cellMatch of rowMatch[2]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = parseXmlAttrs(cellMatch[1]!);
      const body = cellMatch[2] ?? "";
      let colIndex: number;
      if (attrs.r) {
        const letters = /^[A-Z]+/.exec(attrs.r)?.[0] ?? "";
        colIndex = 0;
        for (const ch of letters) colIndex = colIndex * 26 + (ch.charCodeAt(0) - 64);
        nextCol = colIndex + 1;
      } else {
        colIndex = nextCol++;
      }
      if (colIndex < 1 || colIndex > 64) continue;

      let value = "";
      if (attrs.t === "s") {
        const vMatch = /<v[^>]*>([\s\S]*?)<\/v>/.exec(body);
        if (vMatch && vMatch[1] !== "") value = sharedStrings[Number(vMatch[1])] ?? "";
      } else if (attrs.t === "inlineStr") {
        const cleaned = body.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, "");
        for (const tMatch of cleaned.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
          value += decodeXmlEntities(tMatch[1]!);
        }
      } else {
        const vMatch = /<v[^>]*>([\s\S]*?)<\/v>/.exec(body);
        if (vMatch) value = decodeXmlEntities(vMatch[1]!);
      }
      cells.set(colIndex - 1, value);
    }

    const maxCol = Math.max(-1, ...cells.keys());
    const values: string[] = [];
    for (let i = 0; i <= maxCol; i++) values.push(cells.get(i) ?? "");
    rows.push([rowNum, values]);
  }
  return rows;
}

function parseXmlAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of raw.matchAll(/([A-Za-z0-9_:-]+)\s*=\s*"([^"]*)"/g)) {
    attrs[m[1]!] = decodeXmlEntities(m[2]!);
  }
  return attrs;
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, entity: string) => {
    if (entity === "amp") return "&";
    if (entity === "lt") return "<";
    if (entity === "gt") return ">";
    if (entity === "quot") return '"';
    if (entity === "apos") return "'";
    if (entity.startsWith("#x")) return String.fromCodePoint(parseInt(entity.slice(2), 16));
    if (entity.startsWith("#")) return String.fromCodePoint(parseInt(entity.slice(1), 10));
    return _m;
  });
}

function cleanCell(value: string): string {
  return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim().replace(/^\ufeff/, "");
}

function parseDateSeconds(text: string): number | null {
  if (/^\d{5}(?:\.\d+)?$/.test(text)) {
    // Excel 序列日期按 Asia/Shanghai (+08:00) 解析。
    const days = Number(text);
    const utcMs = Date.UTC(1899, 11, 30) + Math.round(days * 86_400_000);
    return Math.floor(utcMs / 1000) - 8 * 3600;
  }
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(text);
  if (!m) return null;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  const hour = Number(m[4] ?? 0), minute = Number(m[5] ?? 0), second = Number(m[6] ?? 0);
  const utcMs = Date.UTC(year, month - 1, day, hour - 8, minute, second);
  return Math.floor(utcMs / 1000);
}

function parseAmountMinor(text: string, rowNum: number): number {
  const cleaned = text.replace(/[¥￥,\s]/g, "");
  if (!cleaned) throw new AppError("INVALID_STATEMENT_AMOUNT", `第 ${rowNum} 行金额为空`);
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) {
    throw new AppError("INVALID_STATEMENT_AMOUNT", `第 ${rowNum} 行金额无效`);
  }
  const cents = num * 100;
  const nearest = Math.round(cents);
  if (Math.abs(cents - nearest) > 1e-6) {
    throw new AppError("INVALID_STATEMENT_AMOUNT", `第 ${rowNum} 行金额精度超过分`);
  }
  return nearest;
}

function extractRecords(tables: TableRow[][]): ParsedStatement {
  const candidates: Array<{ source: "wechat" | "alipay"; header: string[]; rows: TableRow[] }> = [];
  for (const rows of tables) {
    for (let i = 0; i < rows.length; i++) {
      const header = rows[i]![1].map(cleanCell);
      if (header.includes("交易时间") && header.includes("交易对方") && header.includes("收/支")) {
        const source: "wechat" | "alipay" = header.includes("交易订单号") ? "alipay" : "wechat";
        const idCol = source === "alipay" ? "交易订单号" : "交易单号";
        if (!header.includes(idCol)) {
          throw new AppError("INVALID_STATEMENT_HEADER", "账单表头缺少订单号列");
        }
        candidates.push({ source, header, rows: rows.slice(i + 1) });
        break;
      }
    }
  }
  if (candidates.length !== 1) {
    throw new AppError("INVALID_STATEMENT_HEADER", "未找到唯一的微信或支付宝账单明细表");
  }

  const { source, header, rows } = candidates[0]!;
  const records: StatementRecord[] = [];
  const seen = new Set<string>();

  for (const [rowNum, rawValues] of rows) {
    const data: Record<string, string> = {};
    for (let i = 0; i < header.length; i++) {
      data[header[i]!] = cleanCell(rawValues[i] ?? "");
    }
    const dateText = data["交易时间"] ?? "";
    const time = dateText ? parseDateSeconds(dateText) : null;
    const orderId = data["交易订单号"] ?? data["交易单号"] ?? "";
    if (time === null) {
      if (/^\d+$/.test(orderId)) {
        throw new AppError("INVALID_STATEMENT_DATE", `第 ${rowNum} 行交易时间无效`);
      }
      continue;
    }
    const amountText = data["金额"] ?? data["金额(元)"] ?? data["金额（元）"] ?? "";
    const amountMinor = parseAmountMinor(amountText, rowNum);
    const base = {
      source,
      orderId,
      time,
      merchant: data["交易对方"] ?? "",
      item: data["商品说明"] ?? data["商品"] ?? "",
      direction: data["收/支"] ?? "",
      amountMinor,
      currency: "CNY" as const,
      paymentMethod: data["收/付款方式"] ?? data["支付方式"] ?? "",
      status: data["交易状态"] ?? data["当前状态"] ?? "",
      kind: data["交易分类"] ?? data["交易类型"] ?? "",
      note: data["备注"] ?? "",
    };
    const identityHash = createHash("sha256").update(JSON.stringify(base)).digest("hex");
    const id = `${source}:${orderId || identityHash}`;
    if (seen.has(id)) {
      throw new AppError("DUPLICATE_STATEMENT_RECORD", `第 ${rowNum} 行存在重复交易记录`);
    }
    seen.add(id);
    records.push({
      id,
      ...base,
      sourceRow: rowNum,
      dateTime: localDateTime(time),
      amount: decimalRound(amountMinor / 100, 2),
    });
  }

  if (records.length === 0) {
    throw new AppError("EMPTY_STATEMENT", "账单文件中未解析到任何交易记录");
  }
  return { version: 1, source, recordCount: records.length, records };
}
