"""Offline fixtures only. Run with python -B -m unittest discover -s test -p read_bill_test.py."""
import csv
import importlib.util
import io
import json
import os
import random
import struct
import subprocess
import sys
import tempfile
import unittest
import zipfile
import zlib
from pathlib import Path

spec = importlib.util.spec_from_file_location("read_bill", Path(__file__).parents[1] / "scripts" / "read-bill.py")
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)

_CRC_TABLE = []
for _n in range(256):
    _c = _n
    for _ in range(8):
        _c = (0xEDB88320 ^ (_c >> 1)) if (_c & 1) else (_c >> 1)
    _CRC_TABLE.append(_c)


def _write_encrypted_zip(path, filename, payload, password):
    """Build a standard ZipCrypto-encrypted stored ZIP archive using only stdlib."""
    keys = [0x12345678, 0x23456789, 0x34567890]

    def update(byte):
        keys[0] = ((keys[0] >> 8) ^ _CRC_TABLE[(keys[0] ^ byte) & 0xFF]) & 0xFFFFFFFF
        keys[1] = ((keys[1] + (keys[0] & 0xFF)) * 134775813 + 1) & 0xFFFFFFFF
        keys[2] = ((keys[2] >> 8) ^ _CRC_TABLE[(keys[2] ^ (keys[1] >> 24)) & 0xFF]) & 0xFFFFFFFF

    def encrypt_bytes(data):
        out = bytearray()
        for b in data:
            temp = (keys[2] | 2) & 0xFFFF
            keystream = ((temp * (temp ^ 1)) >> 8) & 0xFF
            out.append(b ^ keystream)
            update(b)
        return bytes(out)

    for b in password:
        update(b)
    crc = zlib.crc32(payload) & 0xFFFFFFFF
    header = bytes(range(1, 12)) + bytes([(crc >> 24) & 0xFF])
    encrypted = encrypt_bytes(header + payload)
    name_bytes = filename.encode("utf-8")
    local = struct.pack(
        "<IHHHHHIIIHH",
        0x04034B50, 20, 0x0001, 0, 0, 0, crc, len(encrypted), len(payload), len(name_bytes), 0,
    ) + name_bytes + encrypted
    central = struct.pack(
        "<IHHHHHHIIIHHHHHII",
        0x02014B50, 20, 20, 0x0001, 0, 0, 0, crc, len(encrypted), len(payload),
        len(name_bytes), 0, 0, 0, 0, 0, 0,
    ) + name_bytes
    eocd = struct.pack(
        "<IHHHHIIH",
        0x06054B50, 0, 0, 1, 1, len(central), len(local), 0,
    )
    Path(path).write_bytes(local + central + eocd)


class ReaderTests(unittest.TestCase):
    def csv_file(self, folder, encoding="gb18030", duplicate=False, amount="3.21"):
        out = io.StringIO(newline="")
        writer = csv.writer(out)
        writer.writerow(["Export explanation"])
        writer.writerow(["交易时间", "交易分类", "交易对方", "商品说明", "收/支", "金额", "收/付款方式", "交易状态", "交易订单号"])
        row = ["2024-01-02 08:00:00", "其他", "Fixture公司", "含逗号,和\n换行", "支出", amount, "Fixture银行卡", "交易成功", "fixture-order"]
        writer.writerow(row)
        if duplicate:
            writer.writerow(row)
        path = Path(folder) / "fixture.csv"
        path.write_bytes(out.getvalue().encode(encoding))
        return path

    def test_csv_encoding_quotes_and_cent_precision(self):
        with tempfile.TemporaryDirectory() as folder:
            data = reader.parse(self.csv_file(folder))
            row = data["records"][0]
            self.assertEqual(row["amountMinor"], 321)
            self.assertEqual(row["item"], "含逗号,和\n换行")
            self.assertEqual(row["time"], 1704153600)
            self.assertEqual(row["sourceRow"], 3)
            self.assertEqual(reader.parse(self.csv_file(folder, "utf-8-sig"))["records"], data["records"])

    def test_duplicate_and_invalid_precision_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            with self.assertRaisesRegex(ValueError, "Duplicate"):
                reader.parse(self.csv_file(folder, duplicate=True))
            with self.assertRaisesRegex(ValueError, "cent"):
                reader.parse(self.csv_file(folder, amount="3.211"))

    def test_fallback_identity_survives_export_layout_and_rejects_duplicates(self):
        rng = random.Random(0x51A1C0DE)
        headers = [
            ["交易时间", "交易分类", "交易对方", "商品说明", "收/支", "金额", "收/付款方式", "交易状态", "交易订单号"],
            ["交易时间", "交易类型", "交易对方", "商品", "收/支", "金额(元)", "支付方式", "当前状态", "交易单号"],
        ]
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "fixture.csv"

            def parse_rows(header, rows, prefix=0, encoding="utf-8-sig"):
                content = io.StringIO(newline="")
                writer = csv.writer(content)
                writer.writerows([["账单说明"]] * prefix + [header, *rows])
                path.write_bytes(content.getvalue().encode(encoding))
                return reader.parse(path)["records"]

            for index in range(128):
                header = headers[index % len(headers)]
                status = "交易成功" if index % 2 == 0 else "支付成功"
                cents = rng.randint(1, 100_000)
                first = ["2024-01-02 08:00:00", "其他", "测试商户", "测试、商品", "支出",
                         f"{cents // 100}.{cents % 100:02d}", "测试银行卡", status, ""]
                second = [*first]
                second[5] = f"{(cents + 1) // 100}.{(cents + 1) % 100:02d}"
                with self.subTest(index=index, cents=cents):
                    before = parse_rows(header, [first, second])
                    after = parse_rows(header, [second, first], rng.randint(1, 12), "gb18030")
                    self.assertNotEqual(before[0]["sourceRow"], after[1]["sourceRow"])
                    self.assertNotEqual(before[0]["id"], before[1]["id"])
                    self.assertEqual([row["id"] for row in before], [row["id"] for row in reversed(after)])
                    with self.assertRaisesRegex(ValueError, "Duplicate"):
                        parse_rows(header, [first, first])

    def test_xlsx_sheet_relationships_shared_strings_and_source_rows(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "fixture.xlsx"
            values = ["交易时间", "交易对方", "收/支", "金额(元)", "交易单号", "支付方式", "当前状态",
                      "2024-01-02 08:00:00", "Fixture公司", "支出", "3.21", "fixture-order", "Fixture银行卡", "支付成功"]
            shared = '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' + "".join(
                "<si><t>" + value + "</t></si>" for value in values) + "</sst>"
            rows = ""
            for number, offset in [(5, 0), (6, 7)]:
                rows += '<row r="' + str(number) + '">' + "".join(
                    '<c r="' + chr(65 + i) + str(number) + '" t="s"><v>' + str(offset + i) + "</v></c>"
                    for i in range(7)) + "</row>"
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr("xl/workbook.xml", '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Fixture" r:id="rId1"/></sheets></workbook>')
                archive.writestr("xl/_rels/workbook.xml.rels", '<Relationships><Relationship Id="rId1" Target="worksheets/custom.xml"/></Relationships>')
                archive.writestr("xl/sharedStrings.xml", shared)
                archive.writestr("xl/worksheets/custom.xml", '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + rows + "</sheetData></worksheet>")
            row = reader.parse(path)["records"][0]
            self.assertEqual(row["source"], "wechat")
            self.assertEqual(row["sourceRow"], 6)
            self.assertEqual(row["amountMinor"], 321)

    def test_missing_header_and_nonfinite_money_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "empty.csv"
            path.write_text("not a payment export", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "exactly one"):
                reader.parse(path)
            for value in ["NaN", "Infinity", "-1"]:
                with self.assertRaises(ValueError):
                    reader.parse(self.csv_file(folder, amount=value))

    def test_xlsx_phonetic_ruby_empty_shared_string_optional_r_float_and_short_date(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "excel-edge.xlsx"
            shared = (
                '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                "<si><t>交易时间</t></si>"
                "<si><t>交易对方</t><rPh sb=\"0\" eb=\"2\"><t>jiaoyi</t></rPh></si>"
                "<si><t>收/支</t></si>"
                "<si><t>金额(元)</t></si>"
                "<si><t>交易单号</t></si>"
                "<si><t>支付方式</t></si>"
                "<si><t>当前状态</t></si>"
                "<si><t>商品</t></si>"
                "<si><t>2024/1/2 8:00:00</t></si>"
                "<si><r><t>测试</t></r><r><t>商户</t></r><rPh sb=\"0\" eb=\"2\"><t>ceshi</t></rPh></si>"
                "<si><t>支出</t></si>"
                "<si><t>order-edge-1</t></si>"
                "<si><t>银行卡</t></si>"
                "<si><t>支付成功</t></si>"
                "</sst>"
            )
            # Row 1: header (with optional r omitted on row & cells)
            # Row 2: data with empty t="s" cell (no <v>), IEEE-754 float 19.989999999999998, single-digit date
            sheet = (
                '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
                "<row>"
                + "".join(f'<c t="s"><v>{i}</v></c>' for i in range(8))
                + "</row>"
                "<row>"
                '<c t="s"><v>8</v></c>'
                '<c t="s"><v>9</v></c>'
                '<c t="s"><v>10</v></c>'
                "<c><v>19.989999999999998</v></c>"
                '<c t="s"><v>11</v></c>'
                '<c t="s"><v>12</v></c>'
                '<c t="s"><v>13</v></c>'
                '<c t="s"/>'
                "</row>"
                "</sheetData></worksheet>"
            )
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr("xl/workbook.xml", '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Edge" r:id="rId1"/></sheets></workbook>')
                archive.writestr("xl/_rels/workbook.xml.rels", '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>')
                archive.writestr("xl/sharedStrings.xml", shared)
                archive.writestr("xl/worksheets/sheet1.xml", sheet)
            row = reader.parse(path)["records"][0]
            self.assertEqual(row["merchant"], "测试商户")
            self.assertEqual(row["amountMinor"], 1999)
            self.assertEqual(row["time"], 1704153600)
            self.assertEqual(row["item"], "")

    def test_csv_quoted_crlf_normalized_for_stable_identity(self):
        with tempfile.TemporaryDirectory() as folder:
            p1 = Path(folder) / "lf.csv"
            p2 = Path(folder) / "crlf.csv"
            header = "交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号\n"
            p1.write_bytes((header + '2024-01-02 08:00:00,其他,商户,"a\nb",支出,3.21,银行卡,交易成功,\n').encode("utf-8-sig"))
            p2.write_bytes((header + '2024-01-02 08:00:00,其他,商户,"a\r\nb",支出,3.21,银行卡,交易成功,\r\n').encode("utf-8-sig"))
            self.assertEqual(reader.parse(p1)["records"][0]["id"], reader.parse(p2)["records"][0]["id"])

    def test_zip_reads_csv_and_xlsx_in_memory_ignoring_metadata(self):
        with tempfile.TemporaryDirectory() as folder:
            csv_path = self.csv_file(folder)
            expected_csv = reader.parse(csv_path)
            csv_zip = Path(folder) / "alipay.zip"
            with zipfile.ZipFile(csv_zip, "w") as archive:
                archive.writestr("__MACOSX/._alipay.csv", b"metadata")
                archive.writestr("README.txt", b"explanation")
                archive.writestr("alipay_record.csv", csv_path.read_bytes())
            self.assertEqual(reader.parse(csv_zip), expected_csv)

            xlsx_path = Path(folder) / "wechat.xlsx"
            shared = '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' + "".join(
                f"<si><t>{v}</t></si>" for v in [
                    "交易时间", "交易对方", "收/支", "金额(元)", "交易单号", "支付方式", "当前状态",
                    "2024-01-02 08:00:00", "Fixture公司", "支出", "3.21", "fixture-order", "Fixture银行卡", "支付成功",
                ]
            ) + "</sst>"
            rows = (
                '<row r="1">' + "".join(f'<c r="{chr(65 + i)}1" t="s"><v>{i}</v></c>' for i in range(7)) + "</row>"
                '<row r="2">' + "".join(f'<c r="{chr(65 + i)}2" t="s"><v>{7 + i}</v></c>' for i in range(7)) + "</row>"
            )
            with zipfile.ZipFile(xlsx_path, "w") as archive:
                archive.writestr("xl/workbook.xml", '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>')
                archive.writestr("xl/_rels/workbook.xml.rels", '<Relationships><Relationship Id="rId1" Target="worksheets/s1.xml"/></Relationships>')
                archive.writestr("xl/sharedStrings.xml", shared)
                archive.writestr("xl/worksheets/s1.xml", f'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>{rows}</sheetData></worksheet>')
            xlsx_zip = Path(folder) / "wechat.zip"
            with zipfile.ZipFile(xlsx_zip, "w") as archive:
                archive.writestr("nested/wechat.xlsx", xlsx_path.read_bytes())
            self.assertEqual(reader.parse(xlsx_zip), reader.parse(xlsx_path))

            empty_zip = Path(folder) / "empty.zip"
            with zipfile.ZipFile(empty_zip, "w") as archive:
                archive.writestr("note.txt", b"no bill here")
            with self.assertRaisesRegex(ValueError, "Expected exactly one"):
                reader.parse(empty_zip)

            multi_zip = Path(folder) / "multi.zip"
            with zipfile.ZipFile(multi_zip, "w") as archive:
                archive.writestr("a.csv", csv_path.read_bytes())
                archive.writestr("b.csv", csv_path.read_bytes())
            with self.assertRaisesRegex(ValueError, "Expected exactly one"):
                reader.parse(multi_zip)

    def test_encrypted_zip_in_memory_decryption_and_cli_password_modes(self):
        script = Path(__file__).parents[1] / "scripts" / "read-bill.py"
        secret = "fixture-pass-7391"
        with tempfile.TemporaryDirectory() as folder:
            csv_path = self.csv_file(folder)
            expected = reader.parse(csv_path)
            enc_zip = Path(folder) / "encrypted_alipay.zip"
            _write_encrypted_zip(enc_zip, "alipay_record.csv", csv_path.read_bytes(), secret.encode("utf-8"))

            with self.assertRaisesRegex(ValueError, "password"):
                reader.parse(enc_zip)
            with self.assertRaisesRegex(ValueError, "decrypt"):
                reader.parse(enc_zip, password="wrong-password")
            self.assertEqual(reader.parse(enc_zip, password=secret), expected)

            base_env = {k: v for k, v in os.environ.items() if k != "BILL_ZIP_PASSWORD"}
            # 1. Default BILL_ZIP_PASSWORD env var
            res_default = subprocess.run(
                [sys.executable, str(script), str(enc_zip)],
                env={**base_env, "BILL_ZIP_PASSWORD": secret},
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(res_default.returncode, 0, res_default.stderr)
            self.assertEqual(json.loads(res_default.stdout), expected)

            # 2. Custom --password-env
            res_env = subprocess.run(
                [sys.executable, str(script), str(enc_zip), "--password-env", "CUSTOM_BILL_PWD"],
                env={**base_env, "CUSTOM_BILL_PWD": secret},
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(res_env.returncode, 0, res_env.stderr)
            self.assertEqual(json.loads(res_env.stdout), expected)

            # 3. --password-stdin
            res_stdin = subprocess.run(
                [sys.executable, str(script), str(enc_zip), "--password-stdin"],
                input=secret + "\n", env=base_env,
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(res_stdin.returncode, 0, res_stdin.stderr)
            self.assertEqual(json.loads(res_stdin.stdout), expected)

            # 4. Wrong password fails cleanly without leaking password or file path
            res_wrong = subprocess.run(
                [sys.executable, str(script), str(enc_zip), "--password-env", "CUSTOM_BILL_PWD"],
                env={**base_env, "CUSTOM_BILL_PWD": "wrong-secret-999"},
                capture_output=True, text=True, check=False,
            )
            self.assertNotEqual(res_wrong.returncode, 0)
            self.assertNotIn("wrong-secret-999", res_wrong.stderr)
            self.assertNotIn(str(enc_zip), res_wrong.stderr)

            # 5. Raw --password CLI argument is rejected
            res_raw_flag = subprocess.run(
                [sys.executable, str(script), str(enc_zip), "--password", secret],
                env=base_env, capture_output=True, text=True, check=False,
            )
            self.assertNotEqual(res_raw_flag.returncode, 0)
            self.assertNotIn(secret, res_raw_flag.stderr)


if __name__ == "__main__":
    unittest.main()
