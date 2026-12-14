import assert from "node:assert/strict";
import { describe, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PublicBill } from "../src/ledger/mapper.ts";
import { mergeStatements } from "../src/statement/import.ts";
import { parseStatementBytes, parseStatementFile } from "../src/statement/parser.ts";
import { reconcileRecords } from "../src/statement/reconcile.ts";
import { buildTestZip } from "../src/statement/zip.ts";

function sampleAlipayCsv(extraRow = ""): string {
  return [
    "支付宝交易明细导出说明",
    "交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号",
    `2026-01-02 08:00:00,饮食,测试超市,"含逗号,和\r\n换行",支出,3.21,建行信用卡(1234),交易成功,order-001`,
    extraRow,
  ].filter(Boolean).join("\r\n");
}

function sampleWechatXlsx(dateCell = '<c t="s"><v>8</v></c>'): Uint8Array {
  const shared = [
    "交易时间", "交易对方", "收/支", "金额(元)", "交易单号", "支付方式", "当前状态", "商品",
    "2026/1/2 8:00:00", "测试商户", "支出", "wx-order-1", "建行信用卡(1234)", "支付成功",
  ];
  const sst = `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
    + shared.map((v, i) =>
      i === 9
        ? `<si><r><t>测试</t></r><r><t>商户</t></r><rPh sb="0" eb="2"><t>ceshi</t></rPh></si>`
        : `<si><t>${v}</t></si>`,
    ).join("")
    + `</sst>`;
  const sheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`
    + `<row>` + [0, 1, 2, 3, 4, 5, 6, 7].map((i) => `<c t="s"><v>${i}</v></c>`).join("") + `</row>`
    + `<row>`
    + dateCell + `<c t="s"><v>9</v></c><c t="s"><v>10</v></c>`
    + `<c><v>19.989999999999998</v></c>`
    + `<c t="s"><v>11</v></c><c t="s"><v>12</v></c><c t="s"><v>13</v></c><c t="s"/>`
    + `</row></sheetData></worksheet>`;
  const wb = `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" r:id="rId1"/></sheets></workbook>`;
  const rels = `<Relationships><Relationship Id="rId1" Target="worksheets/custom.xml"/></Relationships>`;
  const enc = (s: string) => new TextEncoder().encode(s);
  return buildTestZip([
    { name: "xl/workbook.xml", data: enc(wb) },
    { name: "xl/_rels/workbook.xml.rels", data: enc(rels) },
    { name: "xl/sharedStrings.xml", data: enc(sst) },
    { name: "xl/worksheets/custom.xml", data: enc(sheet) },
  ]);
}

describe("pure-TS statement parser and reconciler", () => {
  test("parses UTF-8 CSV with quoted multiline fields and rejects duplicates/invalid precision", () => {
    const parsed = parseStatementBytes(new TextEncoder().encode(sampleAlipayCsv()), ".csv");
    assert.equal(parsed.source, "alipay");
    assert.equal(parsed.recordCount, 1);
    const row = parsed.records[0]!;
    assert.equal(row.amountMinor, 321);
    assert.equal(row.amount, 3.21);
    assert.equal(row.item, "含逗号,和\n换行");
    assert.equal(row.dateTime, "2026-01-02 08:00:00");

    const dup = sampleAlipayCsv(`2026-01-02 08:00:00,饮食,测试超市,"含逗号,和\r\n换行",支出,3.21,建行信用卡(1234),交易成功,order-001`);
    assert.throws(() => parseStatementBytes(new TextEncoder().encode(dup), ".csv"), /重复交易/);

    const badPrecision = sampleAlipayCsv().replace("3.21", "3.215");
    assert.throws(() => parseStatementBytes(new TextEncoder().encode(badPrecision), ".csv"), /精度超过分/);
  });

  test("parses WeChat XLSX in memory with ruby phonetic stripping and float rounding", () => {
    const parsed = parseStatementBytes(sampleWechatXlsx(), ".xlsx");
    assert.equal(parsed.source, "wechat");
    assert.equal(parsed.recordCount, 1);
    const row = parsed.records[0]!;
    assert.equal(row.merchant, "测试商户");
    assert.equal(row.amountMinor, 1999);
    assert.equal(row.amount, 19.99);
    assert.equal(row.item, "");
  });

  test("decrypts ZipCrypto-encrypted Alipay ZIP in memory without touching disk", async () => {
    const csvBytes = new TextEncoder().encode(sampleAlipayCsv());
    const plainZip = buildTestZip([
      { name: "__MACOSX/._alipay.csv", data: new Uint8Array([1, 2, 3]) },
      { name: "README.txt", data: new TextEncoder().encode("note") },
      { name: "alipay_2026.csv", data: csvBytes },
    ]);
    const expected = parseStatementBytes(csvBytes, ".csv");
    assert.deepEqual(parseStatementBytes(plainZip, ".zip"), expected);

    const encZip = buildTestZip([{ name: "alipay_2026.csv", data: csvBytes }], "pass-987654");
    assert.throws(() => parseStatementBytes(encZip, ".zip"), /需要提供解压密码/);
    assert.throws(() => parseStatementBytes(encZip, ".zip", "wrong-pass"), /密码错误|失败/);
    assert.deepEqual(parseStatementBytes(encZip, ".zip", "pass-987654"), expected);

    // 验证环境变量读取密码
    const dir = await mkdtemp(join(tmpdir(), "qj-v2-zip-"));
    try {
      const zipPath = join(dir, "alipay.zip");
      await writeFile(zipPath, encZip);
      process.env.TEST_QJ_ZIP_PWD = "pass-987654";
      const fromFile = await parseStatementFile(zipPath, { passwordEnv: "TEST_QJ_ZIP_PWD" });
      assert.deepEqual(fromFile, expected);
    } finally {
      delete process.env.TEST_QJ_ZIP_PWD;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reconciler matches existing aggregates and keeps uncovered items separate", () => {
    const csv = [
      "交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号",
      "2026-01-05 10:00:00,超市,示例超市,矿泉水,支出,4.50,示例信用卡(1234),交易成功,o1",
      "2026-01-06 18:00:00,超市,示例超市,饮料,支出,4.90,示例信用卡(1234),交易成功,o2",
      "2026-01-07 12:00:00,餐饮,示例餐厅,午餐,支出,25.00,示例信用卡(1234),交易成功,o3",
      "2026-01-08 12:30:00,餐饮,示例餐厅,午餐2,支出,20.00,示例信用卡(1234),交易成功,o4",
      "2026-01-08 15:00:00,退款,示例平台,退款,不计收支,10.00,示例信用卡(1234),退款成功,o5",
      "2026-01-08 16:00:00,餐饮,关闭订单,取消,支出,12.00,示例信用卡(1234),交易关闭,o6",
    ].join("\n");
    const parsed = parseStatementBytes(new TextEncoder().encode(csv), ".csv");
    const bills: PublicBill[] = [
      {
        id: "1001", bookId: "1", time: parsed.records[1]!.time, dateTime: parsed.records[1]!.dateTime,
        type: 0, money: 9.4, discount: 0, remark: "示例超市", categoryId: "10", assetId: "1234",
        tagIds: [], imageUrls: [],
      },
    ];
    const summary = reconcileRecords(parsed.records, bills, {
      accounts: [{ contains: "1234", assetId: "1234" }],
    });
    assert.equal(summary.matchedCount, 2);
    assert.equal(summary.matched[0]!.matchType, "aggregate");
    assert.equal(summary.matched[0]!.amount, 9.4);
    assert.equal(summary.unmatchedCount, 2);
    assert.deepEqual(summary.unmatched.map(r => r.recordId), ["alipay:o3", "alipay:o4"]);
    assert.ok(summary.unmatched.every(r => r.merchant === "示例餐厅"));
    assert.equal(parsed.records.filter(r => summary.unmatched.some(u => u.recordId === r.id))
      .reduce((sum, row) => sum + row.amountMinor, 0), 4500);
    assert.equal(summary.needsReviewCount, 1);
    assert.equal(summary.excludedCount, 1);
  });
});

describe("reconciliation evidence", () => {
  const [row] = parseStatementBytes(new TextEncoder().encode(sampleAlipayCsv()), ".csv").records;
  const a = { ...row!, id: "a", amount: 3, amountMinor: 300 };
  const b = { ...a, source: "wechat" as const, id: "b", amount: 5, amountMinor: 500, paymentMethod: "微信卡" };
  const bill: PublicBill = {
    id: "1", bookId: "1", assetId: "10", time: a.time, dateTime: a.dateTime, type: 0,
    money: 3, remark: a.merchant, categoryId: null, tagIds: [], imageUrls: [],
  };
  const accounts = [{ contains: "1234", assetId: "10" }, { contains: "微信卡", assetId: "10" }];

  test("nearby amounts with unrelated, partial or empty names require review", () => {
    for (const remark of ["另一商店", "超市", "", "  "]) {
      const result = reconcileRecords([a], [{ ...bill, remark }], { accounts });
      assert.equal(result.matchedCount, 0);
      assert.equal(result.needsReviewCount, 1);
    }
    assert.equal(reconcileRecords([{ ...a, merchant: "" }], [bill], { accounts }).needsReviewCount, 1);
  });

  test("weak aggregate matches are reviewed without blocking a unique exact match", () => {
    const weak = { ...bill, id: "5", money: 8, remark: "测试超市（分店）" };
    const disputed = reconcileRecords([a, b], [weak], { accounts });
    assert.equal(disputed.unmatchedCount, 0);
    assert.deepEqual(disputed.needsReview.map(x => x.candidateBillIds), [["5"], ["5"]]);
    const exact = { ...weak, id: "6", remark: a.merchant };
    assert.equal(reconcileRecords([a, b], [weak, exact], { accounts }).matched[0]?.billId, "6");
    for (const outside of [{ ...weak, time: weak.time - 3 * 86400 }, { ...weak, assetId: "other" }]) {
      assert.equal(reconcileRecords([a, b], [outside], { accounts }).unmatchedCount, 2);
    }
  });

  test("unknown and conflicting cards cannot be grouped or matched", () => {
    for (const hints of [[], [...accounts, { contains: "卡", assetId: "20" }]]) {
      for (const bills of [[], [{ ...bill, money: 8 }]]) {
        const result = reconcileRecords([a, b], bills, { accounts: hints });
        assert.equal(result.needsReviewCount, 2);
        assert.equal(result.unmatched.length, 0);
      }
    }
    const result = reconcileRecords([a, b], [{ ...bill, money: 9, discount: 1 }], { accounts });
    assert.equal(result.matchedCount, 2);
    assert.equal(result.matched[0]!.amount, 8);
  });

  test("competing candidates never claim a bill or a record by input order", () => {
    const double = { ...bill, id: "2" };
    const aggregate = { ...double, money: 8 };
    for (const [records, bills] of [
      [[a], [bill, double]], [[a, { ...a, id: "c" }], [bill]],
      [[a, b], [bill, aggregate]], [[b, a, { ...a, id: "c" }], [aggregate]],
    ] as const) {
      const result = reconcileRecords([...records], [...bills], { accounts });
      assert.equal(result.needsReviewCount, records.length);
      assert.equal(result.matchedCount, 0);
    }
    assert.throws(() => reconcileRecords([a, { ...a }], [bill], { accounts }), /重复/);
  });

  test("reports competing bill IDs and detects shared candidates across time windows", () => {
    const day = 86_400;
    const second = { ...bill, id: "2", time: bill.time + day * 2 };
    const later = { ...a, id: "later", time: a.time + day * 4 };
    const result = reconcileRecords([later, a], [second, bill], { accounts });
    assert.equal(result.needsReviewCount, 2);
    assert.deepEqual(result.needsReview.find(r => r.recordId === a.id)?.candidateBillIds, ["1", "2"]);
    const separate = { ...second, time: second.time + day };
    assert.equal(reconcileRecords([later, a], [separate, bill], { accounts }).matchedCount, 2);
  });

  test("generated inputs conserve records, net amounts and unique bill claims", () => {
    let seed = 42;
    const draw = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
    for (let i = 0; i < 100; i++) {
      const records = Array.from({ length: 20 }, (_, j) => {
        const amount = 1 + draw(10);
        return { ...a, id: String(j), time: a.time + draw(10) * 86400, amount, amountMinor: amount * 100,
          merchant: "店" + draw(5), paymentMethod: draw(4) ? a.paymentMethod : "未知" };
      });
      const bills = Array.from({ length: draw(30) }, (_, j) => ({
        ...bill, id: String(j), time: a.time + draw(10) * 86400, money: 2 + draw(16), discount: 1, remark: "店" + draw(5),
      }));
      const result = reconcileRecords(records, bills, { accounts });
      const ids = [...result.matched.flatMap(m => m.recordIds), ...result.unmatched.map(u => u.recordId),
        ...result.needsReview.map(r => r.recordId), ...result.excluded.map(r => r.recordId)];
      assert.deepEqual(ids.sort(), records.map(r => r.id).sort());
      assert.equal(result.matchedCount + result.unmatchedCount + result.needsReviewCount + result.excludedCount, records.length);
      assert.equal(new Set(result.matched.map(m => m.billId)).size, result.matched.length);
      // 小样本穷举所有连续组合，与索引算法的双向唯一结果逐一对照。
      const claims: { billId: string; recordIds: string[] }[] = [];
      for (const bill of bills) {
        const same = records.filter(r => r.paymentMethod === a.paymentMethod && r.merchant === bill.remark)
          .sort((x, y) => x.time - y.time || x.id.localeCompare(y.id));
        for (let start = 0; start < same.length; start++) {
          for (let end = start; end < same.length; end++) {
            const batch = same.slice(start, end + 1);
            if (Math.abs(same[end]!.time - bill.time) > 2 * 86400) continue;
            if (batch.reduce((sum, r) => sum + r.amount, 0) !== bill.money - 1) continue;
            claims.push({ billId: bill.id, recordIds: batch.map(r => r.id) });
          }
        }
      }
      const isolated = claims.filter(x => !claims.some(y => x !== y &&
        (x.billId === y.billId || x.recordIds.some(id => y.recordIds.includes(id)))));
      assert.deepEqual(result.matched.map(({ billId, recordIds }) => ({ billId, recordIds }))
        .sort((x, y) => Number(x.billId) - Number(y.billId)), isolated);
    }
  });
});

describe("statement coverage", () => {
  const csv = (extra: string) => parseStatementBytes(new TextEncoder().encode(sampleAlipayCsv(extra)), ".csv");
  const accounts = [{ contains: "1234", assetId: "10" }];
  const parse = (s: string) => parseStatementBytes(new TextEncoder().encode(s), ".csv");

  test("unterminated quoted fields cannot swallow later transactions", () => {
    const broken = sampleAlipayCsv('2026-01-02 11:11,消费,甲店,面包,支出,3,卡A,交易成功,"坏行\n' +
      '2026-01-02 11:12,消费,乙店,早餐,支出,4,卡A,交易成功,o3');
    assert.throws(() => parse(broken), { code: "INVALID_CSV" });
    assert.throws(() => parse(broken + '"extra'), { code: "INVALID_CSV" });
  });

  test("duplicate or ambiguous headers cannot silently replace amounts", () => {
    for (const name of ["金额", "金额(元)", "金额（元）"]) {
      const dup = sampleAlipayCsv().replace("金额,", "金额," + name + ",").replace("3.21,", "3.21,500,");
      assert.throws(() => parse(dup), { code: "INVALID_STATEMENT_HEADER" });
    }
  });

  test("text dates require a time and Excel serial dates are restricted to spreadsheets", () => {
    for (const date of ["2026-01-02", "12345", "46024.5"]) {
      const data = sampleAlipayCsv().replace("2026-01-02 08:00:00", date);
      assert.throws(() => parse(data), { code: "INVALID_STATEMENT_DATE" });
      const zip = buildTestZip([{ name: "file.csv", data: new TextEncoder().encode(data) }]);
      assert.throws(() => parseStatementBytes(zip, ".zip"), { code: "INVALID_STATEMENT_DATE" });
    }
    const xlsx = sampleWechatXlsx("<c><v>46024.5</v></c>");
    assert.equal(parseStatementBytes(xlsx, ".xlsx").records[0]!.dateTime, "2026-01-02 12:00:00");
  });

  test("only decimal amounts and correctly grouped thousands are accepted", () => {
    for (const amount of ['"1,23"', '1 2.00', '0xA', '9e30', '10000000000.00', '1.000000001', '5¥7']) {
      assert.throws(() => parse(sampleAlipayCsv().replace("3.21", amount)), { code: "INVALID_STATEMENT_AMOUNT" });
    }
    assert.throws(() => parse(sampleAlipayCsv().replace("3.21", "1,23")), { code: "INVALID_CSV" });
    const good = parse(sampleAlipayCsv().replace("3.21", '"￥ 1,234,567.80"'));
    assert.equal(good.records[0]!.amountMinor, 123456780);
  });

  test("deduplicates only identical orders within a channel and records each occurrence", () => {
    const a = csv("");
    const shifted = { ...a, records: [{ ...a.records[0]!, sourceRow: 40 }] };
    const wx = parseStatementBytes(sampleWechatXlsx(), ".xlsx");
    const combined = mergeStatements([a, shifted, wx]);
    assert.equal(combined.inputCount, 3);
    assert.equal(combined.records.length, 2);
    assert.equal(combined.duplicateCount, 1);
    assert.deepEqual(combined.duplicates, [{ recordId: "alipay:order-001", fileIndex: 2, sourceRow: 40 }]);
    assert.deepEqual(JSON.parse(JSON.stringify(combined)), combined);
    const outside = mergeStatements([a, shifted], { startTime: a.records[0]!.time + 1 });
    assert.equal(outside.outOfRangeCount, 2);
    assert.equal(outside.duplicateCount + outside.conflictCount + outside.records.length, 0);
  });

  test("conflicting orders are review-only even if one version is closed or outside scope", () => {
    const a = csv("");
    const row = a.records[0]!;
    for (const change of [{ status: "交易关闭" }, { amount: 4, amountMinor: 400 }, { time: row.time - 1 }]) {
      const b = { ...a, records: [{ ...row, ...change }] };
      for (const files of [[a, b], [b, a]]) {
        const m = mergeStatements(files, { startTime: row.time });
        assert.equal(m.inputCount, m.records.length + m.conflictRows + m.duplicateCount + m.outOfRangeCount);
        assert.equal(m.conflictCount, 1);
        assert.equal(m.records[0]!.time, row.time);
        assert.equal(m.records[0]!.variants?.length, 1);
        const result = reconcileRecords(m.records, [], { accounts });
        assert.equal(result.needsReview[0]?.reason, "order_conflict");
        assert.equal(result.matchedCount + result.excludedCount + result.unmatchedCount, 0);
      }
    }
  });

  test("matching details without a trustworthy order number cannot prove duplication", () => {
    const row = "2026-01-05 08:00:00,消费,甲店,早餐,支出,2.00,示例卡(1234),交易成功,";
    const merged = mergeStatements([csv(row + "\n" + row + "/"), csv(row + "-")]);
    assert.equal(merged.duplicateCount, 1); // 两份导出中仅原有 order-001 可安全去重
    assert.equal(merged.conflictRows, 2);
    assert.equal(merged.records[1]?.variants?.length, 2);
    const summary = reconcileRecords(merged.records, [], { accounts });
    assert.equal(summary.needsReview[0]?.reason, "ambiguous_identity");
    assert.equal(summary.unmatchedCount, 1);
  });

  test("never drops rows with malformed dates regardless of order ID format", () => {
    for (const id of ["abc-1", "", "123"]) {
      for (const date of ["", "时间错误", "2026-02-29 08:00:00", "2026-01-02 24:00:00"]) {
        assert.throws(() => csv(`${date},消费,测试商户,早餐,支出,1.00,卡A,交易成功,${id}`), {
          code: "INVALID_STATEMENT_DATE", message: /第 4 行/,
        });
      }
    }
    assert.equal(csv("\r\n,,,,,,,,\r\n共一笔记录\r\n本文件仅供核对使用").recordCount, 1);
  });

  test("does not normalize impossible calendar dates into a different month", () => {
    assert.throws(() => csv("2026-02-30 22:30:00,消费,测试商户,早餐,支出,1.00,卡A,交易成功,123"),
      { code: "INVALID_STATEMENT_DATE" });
  });

  test("suggests individual records before classification and traces exclusions", () => {
    const parsed = csv("2026-01-02 10:00:00,消费,测试超市,汽水,支出,5.00,建行信用卡(1234),交易成功,o2");
    const excluded = { ...parsed.records[0]!, id: "closed", status: "交易关闭" };
    const result = reconcileRecords([...parsed.records, excluded], [], { accounts: [{ contains: "1234", assetId: "10" }] });
    assert.ok(!("suggestedGroups" in result));
    assert.deepEqual(result.unmatched.map(x => x.recordId).sort(), parsed.records.map(r => r.id).sort());
    assert.deepEqual(result.excluded, [{ recordId: "closed", reason: "closed_or_failed" }]);
  });

  test("only unambiguous successful charges can proceed to expense classification", () => {
    const row = csv("").records[0]!;
    for (const status of ["", "未完成支付", "未支付", "等待付款", "处理中", "支付中", "未支付成功", "退款失败", "未知"]) {
      const r = reconcileRecords([{ ...row, status }], [], { accounts });
      assert.equal(r.needsReviewCount, 1, status);
      assert.equal(r.unmatchedCount + r.matchedCount + r.excludedCount, 0);
    }
    for (const status of ["交易成功", "支付成功", "付款成功", "扣款成功"]) {
      assert.equal(reconcileRecords([{ ...row, status }], [], { accounts }).unmatchedCount, 1);
    }
    for (const status of ["交易关闭", "支付失败", "已撤回"]) {
      assert.equal(reconcileRecords([{ ...row, status }], [], { accounts }).excludedCount, 1);
    }
  });
});
