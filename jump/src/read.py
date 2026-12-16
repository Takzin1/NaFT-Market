"""Bounded adapters. PDF is retained as supplemental evidence only."""
import csv
import io
import json
import sys
import zipfile


def unique(pairs):
    if len(pairs) != len(dict(pairs)):
        raise ValueError("duplicate column")
    return dict(pairs)


def rows(fmt, data):
    if fmt == "json":
        return json.loads(data.decode("utf8"), object_pairs_hook=unique)
    if fmt == "pdf":
        from pypdf import PdfReader
        doc = PdfReader(io.BytesIO(data), strict=True)
        if doc.is_encrypted or not 1 <= len(doc.pages) <= 20:
            raise ValueError("unsupported PDF")
        return len(doc.pages)
    if fmt == "xlsx":
        from openpyxl import load_workbook
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            if len(z.infolist()) > 64 or sum(f.file_size for f in z.infolist()) > 2000000:
                raise ValueError("archive limit")
            for f in z.infolist():
                if not f.filename.endswith((".xml", ".rels")) or b"<!DOCTYPE" in z.read(f):
                    raise ValueError("unsupported archive part")
        book = load_workbook(io.BytesIO(data), read_only=True, keep_links=False)
        if len(book.sheetnames) != 1:
            raise ValueError("one sheet required")
        sheet = book.active
        sheet.reset_dimensions()
        table = []
        for row in sheet.iter_rows():
            if len(table) >= 65 or len(row) > 12 or any(c.data_type == "f" for c in row):
                raise ValueError("worksheet limit or formula")
            table.append([str(c.value) if c.value is not None else "" for c in row])
    elif fmt == "csv":
        table = list(csv.reader(io.StringIO(data.decode("utf-8-sig")), strict=True))
    else:
        raise ValueError("unsupported format")
    return [unique(list(zip(table[0], row, strict=True))) for row in table[1:]]


if __name__ == "__main__":
    try:
        print(json.dumps(rows(sys.argv[1], sys.stdin.buffer.read())))
    except Exception:
        sys.exit(1)
