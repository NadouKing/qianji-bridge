import { inflateRawSync } from "node:zlib";
import { AppError } from "../core/errors.ts";

export const MAX_STATEMENT_BYTES = 64 * 1024 * 1024;

export interface ZipEntryInfo {
  name: string;
  flags: number;
  method: number;
  modTime: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  isEncrypted: boolean;
  isDir: boolean;
}

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function findEocd(buf: Uint8Array): number {
  const minOffset = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      return i;
    }
  }
  throw new AppError("INVALID_ZIP", "无效的 ZIP 压缩包");
}

function decodeEntryName(bytes: Uint8Array, utf8Flag: boolean): string {
  if (utf8Flag) return new TextDecoder("utf-8").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("gb18030").decode(bytes);
  }
}

/** 解析 ZIP 中央目录条目列表（纯内存、零外部依赖）。 */
export function listZipEntries(buf: Uint8Array): ZipEntryInfo[] {
  if (buf.length > MAX_STATEMENT_BYTES) {
    throw new AppError("FILE_TOO_LARGE", "输入文件超过 64 MiB 限制");
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const eocd = findEocd(buf);
  const entryCount = view.getUint16(eocd + 10, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  let pos = cdOffset;
  const entries: ZipEntryInfo[] = [];

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > buf.length || view.getUint32(pos, true) !== 0x02014b50) {
      throw new AppError("INVALID_ZIP", "ZIP 中央目录结构损坏");
    }
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const modTime = view.getUint16(pos + 12, true);
    const entryCrc = view.getUint32(pos + 16, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);
    const nameBytes = buf.subarray(pos + 46, pos + 46 + nameLen);
    const name = decodeEntryName(nameBytes, (flags & 0x800) !== 0);
    entries.push({
      name,
      flags,
      method,
      modTime,
      crc32: entryCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isEncrypted: (flags & 0x1) !== 0,
      isDir: name.endsWith("/"),
    });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** 按 PKZIP 标准 ZipCrypto 算法在内存中解密条目负载。 */
function decryptZipCrypto(data: Uint8Array, password: string, expectedCheckByte: number): Uint8Array {
  if (data.length < 12) throw new AppError("ZIP_DECRYPT_FAILED", "加密 ZIP 数据不完整");
  let k0 = 0x12345678 >>> 0;
  let k1 = 0x23456789 >>> 0;
  let k2 = 0x34567890 >>> 0;

  const update = (b: number) => {
    k0 = (CRC_TABLE[(k0 ^ b) & 0xff]! ^ (k0 >>> 8)) >>> 0;
    k1 = (Math.imul((k1 + (k0 & 0xff)) >>> 0, 134775813) + 1) >>> 0;
    k2 = (CRC_TABLE[(k2 ^ (k1 >>> 24)) & 0xff]! ^ (k2 >>> 8)) >>> 0;
  };

  for (const b of new TextEncoder().encode(password)) update(b);

  const decryptInto = (src: Uint8Array, start: number, len: number): Uint8Array => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      const temp = (k2 | 2) & 0xffff;
      const ks = ((temp * (temp ^ 1)) >>> 8) & 0xff;
      const plain = src[start + i]! ^ ks;
      out[i] = plain;
      update(plain);
    }
    return out;
  };

  const header = decryptInto(data, 0, 12);
  if (header[11] !== expectedCheckByte) {
    throw new AppError("ZIP_DECRYPT_FAILED", "ZIP 解压密码错误");
  }
  return decryptInto(data, 12, data.length - 12);
}

/** 读取并按需解密解压单个 ZIP 条目（严格限制最大解压体积并校验 CRC32）。 */
export function readZipEntry(
  buf: Uint8Array,
  entry: ZipEntryInfo,
  options: { password?: string; budget?: { bytes: number } } = {},
): Uint8Array {
  if (entry.uncompressedSize > MAX_STATEMENT_BYTES) {
    throw new AppError("FILE_TOO_LARGE", "ZIP 条目解压体积超过 64 MiB 限制");
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const off = entry.localHeaderOffset;
  if (off + 30 > buf.length || view.getUint32(off, true) !== 0x04034b50) {
    throw new AppError("INVALID_ZIP", "ZIP 本地文件头损坏");
  }
  const nameLen = view.getUint16(off + 26, true);
  const extraLen = view.getUint16(off + 28, true);
  const dataStart = off + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) throw new AppError("INVALID_ZIP", "ZIP 条目数据越界");

  let payload = buf.subarray(dataStart, dataEnd);
  if (entry.isEncrypted) {
    if (entry.method === 99) {
      throw new AppError("ZIP_DECRYPT_FAILED", "暂不支持 WinZip AES 加密 ZIP");
    }
    if (!options.password) {
      throw new AppError("ZIP_PASSWORD_REQUIRED", "加密 ZIP 需要提供解压密码");
    }
    const checkByte = (entry.flags & 0x8) !== 0 ? (entry.modTime >>> 8) & 0xff : (entry.crc32 >>> 24) & 0xff;
    payload = decryptZipCrypto(payload, options.password, checkByte);
  }

  let plain: Uint8Array;
  if (entry.method === 0) {
    plain = payload;
  } else if (entry.method === 8) {
    try {
      plain = new Uint8Array(inflateRawSync(payload, { maxOutputLength: MAX_STATEMENT_BYTES }));
    } catch {
      throw new AppError(entry.isEncrypted ? "ZIP_DECRYPT_FAILED" : "INVALID_ZIP", "ZIP 解压或解密失败");
    }
  } else {
    throw new AppError("INVALID_ZIP", `不支持的 ZIP 压缩方式：${entry.method}`);
  }

  if (options.budget) {
    options.budget.bytes += plain.length;
    if (options.budget.bytes > MAX_STATEMENT_BYTES) {
      throw new AppError("FILE_TOO_LARGE", "ZIP 累计解压体积超过 64 MiB 限制");
    }
  }
  if (crc32(plain) !== entry.crc32) {
    throw new AppError(entry.isEncrypted ? "ZIP_DECRYPT_FAILED" : "INVALID_ZIP", "ZIP 校验失败（密码错误或文件损坏）");
  }
  return plain;
}

/** 构造纯内存标准 ZIP（可选 ZipCrypto 加密），供离线单元测试使用。 */
export function buildTestZip(
  files: Array<{ name: string; data: Uint8Array }>,
  password?: string,
): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = new TextEncoder().encode(file.name);
    const entryCrc = crc32(file.data);
    let payload = file.data;
    let flags = 0x0800; // UTF-8 filename
    if (password) {
      flags |= 0x0001;
      let k0 = 0x12345678 >>> 0;
      let k1 = 0x23456789 >>> 0;
      let k2 = 0x34567890 >>> 0;
      const update = (b: number) => {
        k0 = (CRC_TABLE[(k0 ^ b) & 0xff]! ^ (k0 >>> 8)) >>> 0;
        k1 = (Math.imul((k1 + (k0 & 0xff)) >>> 0, 134775813) + 1) >>> 0;
        k2 = (CRC_TABLE[(k2 ^ (k1 >>> 24)) & 0xff]! ^ (k2 >>> 8)) >>> 0;
      };
      for (const b of new TextEncoder().encode(password)) update(b);
      const header = new Uint8Array(12);
      for (let i = 0; i < 11; i++) header[i] = i + 1;
      header[11] = (entryCrc >>> 24) & 0xff;
      const combined = new Uint8Array(12 + file.data.length);
      combined.set(header, 0);
      combined.set(file.data, 12);
      const encrypted = new Uint8Array(combined.length);
      for (let i = 0; i < combined.length; i++) {
        const temp = (k2 | 2) & 0xffff;
        const ks = ((temp * (temp ^ 1)) >>> 8) & 0xff;
        const p = combined[i]!;
        encrypted[i] = p ^ ks;
        update(p);
      }
      payload = encrypted;
    }

    const local = new Uint8Array(30 + nameBytes.length + payload.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, entryCrc, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, file.data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(payload, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, entryCrc, true);
    cv.setUint32(20, payload.length, true);
    cv.setUint32(24, file.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);
    offset += local.length;
  }

  const cdSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = new Uint8Array(offset + cdSize + 22);
  let pos = 0;
  for (const p of [...localParts, ...centralParts, eocd]) {
    total.set(p, pos);
    pos += p.length;
  }
  return total;
}
