"""Read exported payment files locally with Python 3's standard library. Never writes."""
import csv
import datetime as dt
import decimal
import hashlib
import io
import json
import os
import posixpath
import re
import sys
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path, PurePosixPath

MAX_BYTES = 64 * 1024 * 1024
NS = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


def _read_zip_bounded(archive, name, state, pwd=None):
    chunks = []
    with archive.open(name, pwd=pwd) as stream:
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


def _csv_rows(raw):
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = raw.decode("gb18030")
    return list(enumerate(csv.reader(io.StringIO(text, newline="")), 1))


def xlsx_tables(source):
    with zipfile.ZipFile(source) as archive:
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


def _is_bill_zip_member(info):
    if info.is_dir():
        return False
    normalized = PurePosixPath(info.filename.replace("\\", "/"))
    if any(part == "__MACOSX" or part.startswith("._") for part in normalized.parts):
        return False
    return normalized.suffix.lower() in (".csv", ".xlsx")


def zip_tables(path, password=None):
    with zipfile.ZipFile(path) as archive:
        members = [info for info in archive.infolist() if _is_bill_zip_member(info)]
        if len(members) != 1:
            raise ValueError("Expected exactly one .csv or .xlsx entry in zip")
        member = members[0]
        if member.file_size > MAX_BYTES:
            raise ValueError("Zip entry expanded size exceeds limit")
        is_encrypted = bool(member.flag_bits & 0x1)
        pwd_bytes = None
        if is_encrypted:
            if password is None or password == "" or password == b"":
                raise ValueError("Encrypted zip requires a password")
            pwd_bytes = password if isinstance(password, bytes) else str(password).encode("utf-8")
        try:
            raw = _read_zip_bounded(archive, member, {"bytes": 0}, pwd=pwd_bytes)
        except (RuntimeError, zipfile.BadZipFile) as error:
            raise ValueError("Unable to decrypt zip entry") from error
    suffix = PurePosixPath(member.filename.replace("\\", "/")).suffix.lower()
    if suffix == ".csv":
        yield _csv_rows(raw)
    else:
        yield from xlsx_tables(io.BytesIO(raw))


def tables(path, password=None):
    if path.stat().st_size > MAX_BYTES:
        raise ValueError("Input file exceeds limit")
    suffix = path.suffix.lower()
    if suffix == ".xlsx":
        yield from xlsx_tables(path)
    elif suffix == ".csv":
        yield _csv_rows(path.read_bytes())
    elif suffix == ".zip":
        yield from zip_tables(path, password=password)
    else:
        raise ValueError("Only .xlsx, .csv and .zip exports are supported")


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


def parse(path, password=None):
    candidates = []
    for rows in tables(path, password=password):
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


def _parse_cli_args(argv):
    positional = []
    password_env = None
    password_stdin = False
    i = 0
    while i < len(argv):
        token = argv[i]
        if token == "--password-env":
            if password_env is not None or i + 1 >= len(argv):
                raise ValueError("Invalid --password-env option")
            password_env = argv[i + 1]
            i += 2
        elif token == "--password-stdin":
            if password_stdin:
                raise ValueError("Duplicate --password-stdin option")
            password_stdin = True
            i += 1
        elif token.startswith("--"):
            raise ValueError("Unknown option")
        else:
            positional.append(token)
            i += 1
    if len(positional) != 1:
        raise ValueError("Provide exactly one export file")
    if password_env is not None and password_stdin:
        raise ValueError("Choose either --password-env or --password-stdin")
    if password_env is not None:
        if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", password_env):
            raise ValueError("Invalid environment variable name")
        password = os.environ.get(password_env)
        if not password:
            raise ValueError("Password environment variable is not set")
    elif password_stdin:
        password = sys.stdin.read().rstrip("\r\n")
        if not password:
            raise ValueError("Password stdin is empty")
    else:
        password = os.environ.get("BILL_ZIP_PASSWORD") or None
    return Path(positional[0]), password


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    try:
        file_path, zip_password = _parse_cli_args(sys.argv[1:])
        print(json.dumps(parse(file_path, password=zip_password), ensure_ascii=False))
    except Exception as error:
        # Avoid printing source contents, passwords, file paths or transaction identifiers.
        print(type(error).__name__ + ": unable to parse payment export", file=sys.stderr)
        sys.exit(1)
