import { createHash } from "node:crypto";
import sharp from "sharp";
import { AppError } from "./errors.ts";

// 避免长驻 Bun 进程中 libvips 多线程缓存争用或挂起。
sharp.concurrency(1);
sharp.cache(false);

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 24_000_000;

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

const ATTACHMENT_MIMES = new Map([
  ["png", "image/png"],
  ["jpeg", "image/jpeg"],
  ["webp", "image/webp"],
]);

export async function imageIdentity(bytes: Buffer) {
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) {
    throw new AppError("INVALID_IMAGE_SIZE", "图片大小必须为 1 字节至 8 MiB");
  }
  try {
    const input = sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "warning" });
    const metadata = await input.metadata();
    if (!["png", "jpeg"].includes(metadata.format ?? "") || (metadata.pages ?? 1) !== 1) throw new Error();
    const { data, info } = await input.rotate().toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return {
      mime: metadata.format === "png" ? "image/png" : "image/jpeg",
      width: info.width,
      height: info.height,
      sha256: sha256(bytes),
      pixels: sha256(data),
    };
  } catch {
    throw new AppError("INVALID_IMAGE", "仅支持可完整解码的单帧 PNG 或 JPEG，最多 2400 万像素");
  }
}

export function decodeImageBase64(encoded: string): Buffer {
  if (
    !encoded.length ||
    encoded.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)
  ) {
    throw new AppError("INVALID_IMAGE_BASE64", "图片必须为不含 data URL 前缀的标准 Base64，最多 8 MiB");
  }
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64") !== encoded) {
    throw new AppError("INVALID_IMAGE_BASE64", "Base64 编码无效");
  }
  return bytes;
}

/** 七牛内容 ETag 算法（支持单块与多分块）。 */
export function imageEtag(bytes: Buffer): string {
  const parts: Buffer[] = [];
  for (let offset = 0; offset < bytes.length; offset += 4 * 1024 * 1024) {
    parts.push(createHash("sha1").update(bytes.subarray(offset, offset + 4 * 1024 * 1024)).digest());
  }
  if (!parts.length) parts.push(createHash("sha1").update("").digest());
  const combined = parts.length === 1
    ? Buffer.concat([Buffer.from([0x16]), parts[0]!])
    : Buffer.concat([Buffer.from([0x96]), createHash("sha1").update(Buffer.concat(parts)).digest()]);
  return combined.toString("base64url");
}

export function imageUploadHost(token: string): string {
  try {
    const policy = JSON.parse(Buffer.from(token.split(":")[2]!, "base64url").toString("utf8"));
    const regions: Record<string, string> = {
      "up.qiniu.com": "", "upload.qiniu.com": "",
      "up-z1.qiniu.com": "-z1", "upload-z1.qiniu.com": "-z1",
      "up-z2.qiniu.com": "-z2", "upload-z2.qiniu.com": "-z2",
      "up-na0.qiniu.com": "-na0", "upload-na0.qiniu.com": "-na0",
      "up-as0.qiniu.com": "-as0", "upload-as0.qiniu.com": "-as0",
    };
    for (const candidate of policy.upHosts) {
      const url = new URL(candidate);
      if (
        Object.hasOwn(regions, url.hostname) &&
        ["http:", "https:"].includes(url.protocol) &&
        url.pathname === "/" &&
        !url.username && !url.password && !url.port && !url.search && !url.hash
      ) {
        return `https://upload${regions[url.hostname]}.qiniup.com/`;
      }
    }
  } catch { /* 无效策略不作为任意请求目标 */ }
  throw new AppError("UPLOAD_HOST_UNSUPPORTED", "上传令牌未提供受支持的存储地址");
}

async function boundedBody(response: Response, limit: number): Promise<Buffer> {
  if (!response.ok || !response.body) throw new AppError("IMAGE_HTTP_ERROR", "图片服务未返回成功响应");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new AppError("IMAGE_RESPONSE_TOO_LARGE", "图片服务响应超过大小限制");
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** 直接读取钱迹 CDN 账单原图，不附带任何账号凭据。 */
export async function readBillImage(fetchImpl: FetchLike, imageUrl: string): Promise<{ mimeType: string; data: string }> {
  let url: URL;
  try {
    url = new URL(imageUrl);
  } catch {
    throw new AppError("INVALID_BILL_IMAGE_URL", "账单图片地址格式无效");
  }
  if (url.origin !== "https://billimg.qianjiapp.com" || url.username || url.password || url.search || url.hash) {
    throw new AppError("INVALID_BILL_IMAGE_URL", "账单图片地址不属于钱迹图片服务");
  }
  const supported = [...ATTACHMENT_MIMES.values()];
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { accept: supported.join(",") },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new AppError("IMAGE_HTTP_ERROR", "无法连接钱迹图片服务");
  }
  const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!response.ok || !supported.includes(mimeType)) {
    await response.body?.cancel().catch(() => {});
    throw new AppError("IMAGE_HTTP_ERROR", "钱迹图片服务未返回可用图片");
  }
  const bytes = await boundedBody(response, MAX_IMAGE_BYTES);
  try {
    const input = sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "warning" });
    const { format, pages = 1 } = await input.metadata();
    if (pages !== 1 || ATTACHMENT_MIMES.get(format ?? "") !== mimeType) throw new Error();
    await input.stats();
  } catch {
    throw new AppError("INVALID_IMAGE", "仅支持单帧 PNG、JPEG 或 WebP，最多 2400 万像素");
  }
  return { mimeType, data: bytes.toString("base64") };
}

/** 上传账单附件至钱迹七牛存储，并回读 CDN 校验像素一致性。 */
export async function uploadImage(fetchImpl: FetchLike, uid: string, bytes: Buffer, token: string) {
  const original = await imageIdentity(bytes);
  const imageKey = sha256(Buffer.from(`${uid}:${original.sha256}`)).slice(0, 32);
  const form = new FormData();
  form.set("token", token);
  form.set("key", imageKey);
  form.set("file", new Blob([new Uint8Array(bytes)], { type: original.mime }), "image");
  const host = imageUploadHost(token);
  let receipt: unknown;
  try {
    const response = await fetchImpl(host, {
      method: "POST",
      body: form,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    receipt = JSON.parse((await boundedBody(response, 100_000)).toString("utf8"));
  } catch {
    throw new AppError("IMAGE_UPLOAD_UNCERTAIN", "上传结果未确认，请查询原请求，不重发上传");
  }
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    throw new AppError("IMAGE_UPLOAD_UNCERTAIN", "存储回执格式无效");
  }
  const record = receipt as Record<string, unknown>;
  if (record.key !== imageKey || record.hash !== imageEtag(bytes)) {
    throw new AppError("IMAGE_UPLOAD_UNCERTAIN", "存储回执与图片内容不符");
  }
  let fileVerified = false;
  let pixelsVerified = false;
  try {
    const response = await fetchImpl(`https://billimg.qianjiapp.com/${imageKey}!huge`, {
      headers: { accept: "image/png,image/jpeg" },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!/^image\/(?:png|jpeg)(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel().catch(() => {});
      throw new Error();
    }
    const downloaded = await imageIdentity(await boundedBody(response, MAX_IMAGE_BYTES));
    fileVerified = downloaded.sha256 === original.sha256;
    pixelsVerified = downloaded.width === original.width
      && downloaded.height === original.height
      && downloaded.pixels === original.pixels;
  } catch { /* 存储回执与 CDN 回读核验分开报告 */ }
  return { imageKey, sha256: original.sha256, storageVerified: true, fileVerified, pixelsVerified };
}
