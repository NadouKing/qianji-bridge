"""Read exported payment files locally with Python 3's standard library. Never writes."""
import csv
import datetime as dt
import decimal
import hashlib
import io
import json
import posixpath
import re
import sys
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

MAX_BYTES = 64 * 1024 * 1024
NS = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


def _read_zip_bounded(archive, name, state):
    chunks = []
    with archive.open(name) as stream:
        while True:
            chunk = stream.read(65536)
            if not chunk:
                break
            state["bytes"] += len(chunk)
            if state["bytes"] > MAX_BYTES:
                raise ValueError("Workbook expanded size exceeds limit")
            chunks.append(chunk)
    return b"".join(chunks)


def _shared_string_text(item):
    direct = "".join(t.text or "" for t in item.findall("s:t", NS))
    runs = "".join(t.text or "" for t in item.findall("s:r/s:t", NS))
    return direct + runs


def xlsx_tables(path):
    with zipfile.ZipFile(path) as archive:
        if sum(x.file_size for x in archive.infolist()) > MAX_BYTES:
            raise ValueError("Workbook expanded size exceeds limit")
        budget = {"bytes": 0}
        shared = []
        if "xl/sharedStrings.xml" in archive.namelist():
            sst = ET.fromstring(_read_zip_bounded(archive, "xl/sharedStrings.xml", budget))
            for item in sst.findall("s:si", NS):
                shared.append(_shared_string_text(item))
        rels = {r.attrib["Id"]: r.attrib["Target"] for r in
                ET.fromstring(_read_zip_bounded(archive, "xl/_rels/workbook.xml.rels", budget))}
        sheets = ET.fromstring(_read_zip_bounded(archive, "xl/workbook.xml", budget)).findall("s:sheets/s:sheet", NS)
        for sheet in sheets:
            rid = sheet.attrib["{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"]
            target = rels[rid]
            name = target.lstrip("/") if target.startswith("/") else posixpath.normpath("xl/" + target)
            rows = []
            next_row = 1
            for row in ET.fromstring(_read_zip_bounded(archive, name, budget)).findall("s:sheetData/s:row", NS):
                row_num = int(row.attrib["r"]) if "r" in row.attrib else next_row
                next_row = row_num + 1
                cells = {}
                next_col = 1
                for cell in row.findall("s:c", NS):
                    ref = cell.attrib.get("r")
                    if ref:
                        col = re.match(r"[A-Z]+", ref).group()
                        index = 0
                        for char in col:
                            index = index * 26 + ord(char) - 64
                        next_col = index + 1
                    else:
                        index = next_col
                        next_col += 1
                    if index > 64:
                        continue
                    value = cell.findtext("s:v", default="", namespaces=NS)
                    cell_type = cell.attrib.get("t")
                    if cell_type == "s":
                        value = shared[int(value)] if value != "" else ""
                    elif cell_type == "inlineStr":
                        is_elem = cell.find("s:is", NS)
                        value = _shared_string_text(is_elem) if is_elem is not None else ""
                    cells[index - 1] = value
                rows.append((row_num, [cells.get(i, "") for i in range(max(cells, default=-1) + 1)]))
            yield rows


def tables(path):
    if path.stat().st_size > MAX_BYTES:
        raise ValueError("Input file exceeds limit")
    if path.suffix.lower() == ".xlsx":
        yield from xlsx_tables(path)
    elif path.suffix.lower() == ".csv":
        raw = path.read_bytes()
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError:
            text = raw.decode("gb18030")
        yield list(enumerate(csv.reader(io.StringIO(text, newline="")), 1))
    else:
        raise ValueError("Only .xlsx and .csv exports are supported")


def clean(value):
    return str(value).replace("\r\n", "\n").replace("\r", "\n").strip().lstrip("\ufeff")


def _parse_date_text(date_text):
    if re.match(r"^\d{5}(\.\d+)?$", date_text):
        return dt.datetime(1899, 12, 30) + dt.timedelta(days=float(date_text))
    match = re.match(
        r"^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$",
        date_text,
    )
    if not match:
        return None
    return dt.datetime(
        int(match.group(1)), int(match.group(2)), int(match.group(3)),
        int(match.group(4) or 0), int(match.group(5) or 0), int(match.group(6) or 0),
    )


def _parse_amount_minor(amount_text, row_number):
    raw_amount = decimal.Decimal(re.sub(r"[¥￥,\s]", "", amount_text))
    if not raw_amount.is_finite() or raw_amount < 0:
        raise ValueError("Invalid cent amount at source row " + str(row_number))
    cents = raw_amount * 100
    nearest = cents.to_integral_value(rounding=decimal.ROUND_HALF_UP)
    if abs(cents - nearest) > decimal.Decimal("1e-7"):
        raise ValueError("Invalid cent amount at source row " + str(row_number))
    return int(nearest)


def parse(path):
    candidates = []
    for rows in tables(path):
        for i, (row_number, values) in enumerate(rows):
            header = [clean(x) for x in values]
            if "交易时间" in header and "交易对方" in header and "收/支" in header:
                source = "alipay" if "交易订单号" in header else "wechat"
                required = ["交易时间", "交易对方", "收/支",
                            "交易订单号" if source == "alipay" else "交易单号"]
                if not all(x in header for x in required):
                    raise ValueError("Payment header is missing required columns")
                candidates.append((source, header, rows[i + 1:]))
                break
    if len(candidates) != 1:
        raise ValueError("Expected exactly one payment table")
    source, header, rows = candidates[0]
    result, seen = [], set()
    for row_number, values in rows:
        data = dict(zip(header, [clean(x) for x in values]))
        date_text = data.get("交易时间", "")
        date = _parse_date_text(date_text) if date_text else None
        if date is None:
            if data.get("交易订单号", data.get("交易单号", "")).isdigit():
                raise ValueError("Invalid transaction date at source row " + str(row_number))
            continue
        if date.tzinfo is None:
            date = date.replace(tzinfo=dt.timezone(dt.timedelta(hours=8)))
        amount_text = data.get("金额", data.get("金额(元)", data.get("金额（元）", "")))
        amount_minor = _parse_amount_minor(amount_text, row_number)
        record = {
            "source": source, "sourceRow": row_number,
            "orderId": data.get("交易订单号", data.get("交易单号", "")),
            "time": int(date.timestamp()), "merchant": data["交易对方"],
            "item": data.get("商品说明", data.get("商品", "")),
            "direction": data["收/支"], "amountMinor": amount_minor, "currency": "CNY",
            "paymentMethod": data.get("收/付款方式", data.get("支付方式", "")),
            "status": data.get("交易状态", data.get("当前状态", "")),
            "kind": data.get("交易分类", data.get("交易类型", "")),
            "note": data.get("备注", ""),
        }
        identity = {key: value for key, value in record.items() if key != "sourceRow"}
        record["id"] = source + ":" + (record["orderId"] or hashlib.sha256(
            json.dumps(identity, ensure_ascii=False, sort_keys=True).encode()).hexdigest())
        if record["id"] in seen:
            raise ValueError("Duplicate transaction at source row " + str(row_number))
        seen.add(record["id"])
        result.append(record)
    if not result:
        raise ValueError("No transactions found")
    return {"version": 1, "source": source, "records": result}


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    try:
        print(json.dumps(parse(Path(sys.argv[1])), ensure_ascii=False))
    except Exception as error:
        # Avoid printing source contents, file paths or transaction identifiers.
        print(type(error).__name__ + ": unable to parse payment export", file=sys.stderr)
        sys.exit(1)
