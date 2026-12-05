"""Exercise saving an edited workbook and loading all three standalone packages."""
import json
import re
import subprocess
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from zipfile import ZipFile

import sync


def save_edits(output, edits):
    with ZipFile(sync.BOOK) as origin, ZipFile(output, "w") as copy:
        for item in origin.infolist():
            data = origin.read(item)
            if item.filename == "xl/worksheets/sheet1.xml":
                sheet = ET.fromstring(data)
                for address, value in edits.items():
                    cell = sheet.find(f".//s:c[@r='{address}']", sync.NS)
                    for child in list(cell):
                        cell.remove(child)
                    cell.set("t", "inlineStr")
                    tag = "{" + sync.NS["s"] + "}"
                    ET.SubElement(ET.SubElement(cell, tag + "is"), tag + "t").text = value
                data = ET.tostring(sheet, encoding="utf-8")
            copy.writestr(item, data)


def save_damaged(output, part, change):
    """Copy the workbook with one raw part altered, or removed when change returns None."""
    with ZipFile(sync.BOOK) as origin, ZipFile(output, "w") as copy:
        for item in origin.infolist():
            data = origin.read(item)
            if item.filename == part:
                data = change(data)
            if data is not None:
                copy.writestr(item, data)


class WorkbookIntegration(unittest.TestCase):
    def test_edit_publish_and_reject_invalid_workbook(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            book = root / "台词.xlsx"
            edits = {}
            rows = iter(sync.read_rows(sync.BOOK))
            _, header = next(rows)
            role_col, _, first_col, reply_col, event_col, order_col = [
                next(col for col in header if header[col] == name) for name in sync.HEADERS]
            index = {}
            for n, row in sorted(rows, key=lambda item: int(item[1][order_col])):
                if "poke" in map(str.strip, row[event_col].split("|")):
                    index.setdefault(row[role_col], n)
            self.assertEqual(set(index), set(sync.HOSTS))
            for role, n in index.items():
                edits[first_col + n] = role + " <$&> </script>，你好！"
                # Blank lines and spaces around a cell are dropped. Only Gemini's poke fills {quota_5h}.
                edits[reply_col + n] = "\n上句\n下句" + (" {quota_5h}" if role == "Gemini 猫娘" else "") + "  \n"
                (root / sync.HOSTS[role][0]).parent.mkdir(parents=True)
            save_edits(book, edits)
            sync.sync(book, root)
            sync.sync(book, root, check=True)
            for role, (filename, _) in sync.HOSTS.items():
                payload = [dict(op="next", event="poke", options={"values": {"quota_5h": "小云"}}),
                           dict(op="takeReply")]
                result = subprocess.run(["node", str(root / filename), "--stdio"],
                                        input="\n".join(map(json.dumps, payload)) + "\n", capture_output=True,
                                        text=True, encoding="utf-8", timeout=10, check=True)
                group, reply = [json.loads(line)["result"] for line in result.stdout.splitlines()]
                expected = "上句\n下句" + (" 小云" if role == "Gemini 猫娘" else "")
                self.assertEqual(group, [role + " <$&> </script>，你好！", expected])
                self.assertEqual(reply, group[1])
            before = {name: (root / name).read_bytes() for name, _ in sync.HOSTS.values()}
            row = index["Claude 大小姐"]
            for change, error in [({event_col + row: "misspelled"}, "misspelled"),
                                  ({event_col + row: "poke|poke"}, "顺序重复"),
                                  ({event_col + row: "reviewTitle"}, "固定提示"),
                                  ({reply_col + row: "额度还剩 {quota_5h}%"}, r"不会代入 \{quota_5h\}"),
                                  ({first_col + row: "{project} 又来了"}, "可用的变量：无"),
                                  ({first_col + row: "长" * 81}, "81 字"),
                                  ({first_col + row: "\n".join("一二三四五六")}, "6 行")]:
                with self.subTest(change=change):
                    save_edits(book, {**edits, **change})
                    with self.assertRaisesRegex(ValueError, error):
                        sync.sync(book, root)
                    self.assertTrue(all((root / name).read_bytes() == data for name, data in before.items()))

    def test_damaged_workbooks_report_a_readable_error(self):
        header = rb'<c r="A1" s="1" t="s"><v>0</v></c>'
        cases = [("xl/workbook.xml", lambda data: data.replace(b'r:id="rId1"', b'r:id="rId9"'), "数据位置"),
                 ("xl/workbook.xml", lambda data: None, "缺少 xl/workbook.xml"),
                 ("xl/worksheets/sheet1.xml", lambda data: data.replace(header, b'<c s="1" t="s"><v>0</v></c>'), "位置信息"),
                 ("xl/worksheets/sheet1.xml", lambda data: data.replace(header, b'<c r="A1" s="1" t="s"><v>99999</v></c>'),
                  "A1 的文字丢失"),
                 ("xl/worksheets/sheet1.xml", lambda data: data.replace(header, b'<c r="A1" s="1" t="inlineStr"/>'), "表头")]
        with tempfile.TemporaryDirectory() as tmp:
            for part, change, error in cases:
                with self.subTest(part=part, error=error):
                    book = Path(tmp) / "损坏.xlsx"
                    save_damaged(book, part, change)
                    with self.assertRaisesRegex(ValueError, error):
                        sync.compile_book(book)

    def test_current_lines_fit_the_rules(self):
        # The checked-in workbook already satisfies every rule, so --check output stays byte-identical.
        catalogs = sync.compile_book(sync.BOOK)
        for role, events in catalogs.items():
            for event, groups in events.items():
                for line in (line for group in groups for line in group):
                    self.assertEqual(line, line.strip())
                    self.assertLessEqual(len(line), sync.MAX_CHARS)
                    self.assertLessEqual(set(re.findall(sync.PLACEHOLDER, line)), sync.PLACEHOLDERS.get((role, event), set()))


if __name__ == "__main__":
    unittest.main()
