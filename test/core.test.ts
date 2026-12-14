import assert from "node:assert/strict";
import { describe, test } from "bun:test";
import sharp from "sharp";
import { decodeImageBase64, imageEtag, imageIdentity, imageUploadHost, readBillImage } from "../src/core/attachments.ts";
import { decimalAdd, decimalDivide, decimalMultiply, decimalRound, decimalSubtract, requireMoney } from "../src/core/decimal.ts";
import { fingerprint } from "../src/core/fingerprint.ts";
import { createBillId, isOptionalPositiveLongId, isPositiveLongId } from "../src/core/ids.ts";
import { createReqidv2, createTok, parseQianjiJson, QianjiClient, stringifyQianjiPayload } from "../src/core/protocol.ts";
import { localDate, localDateTime, parseDayBoundary } from "../src/core/time.ts";

describe("core primitives", () => {
  test("64-bit Java long IDs preserve precision through JSON parse and stringify", () => {
    const bigId = "1797053975878114625";
    assert.equal(isPositiveLongId(bigId), true);
    assert.equal(isPositiveLongId("9223372036854775807"), true);
    assert.equal(isPositiveLongId("9223372036854775808"), false);
    assert.equal(isOptionalPositiveLongId("-1"), true);
    assert.equal(isPositiveLongId(createBillId()), true);

    const parsed = parseQianjiJson(`{"id":${bigId},"nested":{"bookid":9223372036854775807}}`) as Record<string, unknown>;
    assert.equal(JSON.stringify(parsed), `{"id":${bigId},"nested":{"bookid":9223372036854775807}}`);

    const serialized = stringifyQianjiPayload({
      bills: {
        changelist: [{ id: bigId, bookid: "123", cateid: "456", assetid: "-1", remark: "1797053975878114625" }],
        dellist: [bigId],
      },
    });
    assert.ok(serialized.includes(`"id":${bigId}`));
    assert.ok(serialized.includes(`"remark":"${bigId}"`));
    assert.ok(serialized.includes(`"dellist":[${bigId}]`));
  });

  test("decimal math avoids IEEE-754 drift and enforces money bounds", () => {
    assert.equal(decimalAdd(0.1, 0.2), 0.3);
    assert.equal(decimalSubtract(19.99, 9.4), 10.59);
    assert.equal(decimalMultiply(50, 0.0012), 0.06);
    assert.equal(decimalDivide(50 * 0.0012, 1.0012, 2), 0.06);
    assert.equal(decimalRound(1.005, 2), 1.01);
    assert.equal(requireMoney(9.4, "金额"), 9.4);
    assert.throws(() => requireMoney(0, "金额"), /必须大于 0/);
    assert.throws(() => requireMoney(1.234, "金额"), /两位小数/);
  });

  test("time helpers use Asia/Shanghai boundaries deterministically", () => {
    const start = parseDayBoundary("2026-02-28", false);
    const end = parseDayBoundary("2026-02-28", true);
    assert.equal(end - start, 86_399);
    assert.equal(localDate(start), "2026-02-28");
    assert.equal(localDateTime(start), "2026-02-28 00:00:00");
    assert.equal(localDateTime(end), "2026-02-28 23:59:59");
    assert.throws(() => parseDayBoundary("2026-02-30"), /无效日期/);
  });

  test("calendar boundaries round-trip across leap days, Shanghai DST and year changes", () => {
    for (const day of ["1989-04-16", "1991-09-15", "2000-02-29", "2024-12-31", "2025-01-01"]) {
      const first = parseDayBoundary(day, false);
      const end = parseDayBoundary(day, true);
      assert.equal(localDateTime(first), day + " 00:00:00");
      assert.equal(localDateTime(end), day + " 23:59:59");
      assert.notEqual(localDate(end + 1), day);
      assert.notEqual(localDate(first - 1), day);
    }
  });

  test("fingerprint is key-order independent", () => {
    assert.equal(fingerprint({ b: 2, a: { y: 1, x: 0 } }), fingerprint({ a: { x: 0, y: 1 }, b: 2 }));
  });

  test("attachment helpers enforce host allowlist, valid PNG decoding and ETag", async () => {
    const png = await sharp({
      create: { width: 2, height: 2, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } },
    }).png().toBuffer();
    const b64 = png.toString("base64");
    assert.deepEqual(decodeImageBase64(b64), png);
    const id = await imageIdentity(png);
    assert.equal(id.mime, "image/png");
    assert.equal(id.width, 2);
    assert.ok(imageEtag(png).length > 10);

    const policy = Buffer.from(JSON.stringify({ upHosts: ["https://up-z2.qiniu.com/"] })).toString("base64url");
    assert.equal(imageUploadHost(`ak:sig:${policy}`), "https://upload-z2.qiniup.com/");
    const badPolicy = Buffer.from(JSON.stringify({ upHosts: ["https://evil.example.com/"] })).toString("base64url");
    assert.throws(() => imageUploadHost(`ak:sig:${badPolicy}`), /受支持的存储地址/);

    await assert.rejects(readBillImage(fetch, "https://evil.example.com/x.png"), /不属于钱迹图片服务/);
    const mockFetch = async () => new Response(new Uint8Array(png), { headers: { "content-type": "image/png" } });
    const img = await readBillImage(mockFetch, "https://billimg.qianjiapp.com/testkey!webporigin");
    assert.equal(img.mimeType, "image/png");
    assert.equal(img.data, b64);
  });

  test("protocol signing and login/error classification", async () => {
    const reqid = createReqidv2("account", "login", 1_700_000_000_000);
    assert.equal(reqid.length, 32);
    assert.equal(createTok(reqid, "account", "login").length, 32);

    const client = new QianjiClient({
      now: () => 1_700_000_000_000,
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/account/login") {
          return new Response(JSON.stringify({
            ec: 200,
            data: { token: "tok-123", user: { id: 10001, name: "tester" }, books: [{ bookid: 1, name: "默认" }] },
          }));
        }
        return new Response(JSON.stringify({ ec: 401, em: "utoken 已过期" }));
      },
    });
    const login = await client.login("user", "pass", "dev-1");
    assert.equal(login.uid, "10001");
    assert.equal(login.utoken, "tok-123");
    await assert.rejects(
      client.listBooks({ uid: "10001", utoken: "expired", devid: "dev-1" }),
      /登录状态已失效/,
    );
  });
});
