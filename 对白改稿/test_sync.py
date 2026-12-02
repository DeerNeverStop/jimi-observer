"""Exercise saving an edited workbook and loading all three standalone packages."""
import json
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
                edits[reply_col + n] = "上句\n下句 {name}"
                (root / sync.HOSTS[role][0]).parent.mkdir(parents=True)
            save_edits(book, edits)
            sync.sync(book, root)
            sync.sync(book, root, check=True)
            for role, (filename, _) in sync.HOSTS.items():
                payload = [dict(op="next", event="poke", options={"values": {"name": "小云"}}),
                           dict(op="takeReply")]
                result = subprocess.run(["node", str(root / filename), "--stdio"],
                                        input="\n".join(map(json.dumps, payload)) + "\n", capture_output=True,
                                        text=True, encoding="utf-8", timeout=10, check=True)
                group, reply = [json.loads(line)["result"] for line in result.stdout.splitlines()]
                self.assertEqual(group, [role + " <$&> </script>，你好！", "上句\n下句 小云"])
                self.assertEqual(reply, group[1])
            before = {name: (root / name).read_bytes() for name, _ in sync.HOSTS.values()}
            row = index["Claude 大小姐"]
            for change, error in [({event_col + row: "misspelled"}, "misspelled"),
                                  ({event_col + row: "poke|poke"}, "顺序重复"),
                                  ({event_col + row: "reviewTitle"}, "固定提示")]:
                with self.subTest(change=change):
                    save_edits(book, {**edits, **change})
                    with self.assertRaisesRegex(ValueError, error):
                        sync.sync(book, root)
                    self.assertTrue(all((root / name).read_bytes() == data for name, data in before.items()))


if __name__ == "__main__":
    unittest.main()
