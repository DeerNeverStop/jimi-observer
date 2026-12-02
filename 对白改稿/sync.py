"""Compile the editable Excel dialogue table into three standalone host modules."""

import argparse
import json
import os
import posixpath
import re
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path
from zipfile import BadZipFile, ZipFile

HERE = Path(__file__).resolve().parent
BOOK = HERE / "三角色台词总表.xlsx"
NS = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
REL_ID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
HEADERS = ("角色", "触发场景", "首句或提示", "接话", "事件键", "顺序")
HOSTS = {
    "Gemini 猫娘": ("gemini-observer/hud/dialogue.js",
                  "opening quotaLow quotaEmpty quotaRevived poke playful review statusWaiting statusWorking statusPoke statusPlayful statusIdle"),
    "Claude 大小姐": ("claude-observer/widget/dialogue.js",
                    "opening quotaLow quotaEmpty quotaRevived poke playful comboTitle comboFooter quotaHint cacheHint quoteTitle quoteHint "
                    "reviewTitle reviewFooter turnTitle turnNoData handoffFooter quotaTitle cacheTitle "
                    "statusWaiting statusWorking statusTired statusIdle dashboardWorking dashboardIdle"),
    "Codex 白龙娘": ("codex-observer/widget/dialogue.js",
                   "opening quotaLow quotaEmpty quotaRevived idle working focus done interrupted unknown "
                   "poke playful panelDone panelInterrupted panelFocus panelWorking panelIdle "
                   "dashboardUnavailable dashboardConnecting"),
}
INTERACTIVE = {
    "Gemini 猫娘": {"opening", "quotaLow", "quotaEmpty", "quotaRevived", "poke", "playful"},
    "Claude 大小姐": {"opening", "quotaLow", "quotaEmpty", "quotaRevived", "poke", "playful"},
    "Codex 白龙娘": set("opening quotaLow quotaEmpty quotaRevived idle working focus done interrupted unknown poke playful".split()),
}


def cell_text(element):
    # A rich-text cell may contain several formatting runs. Phonetic annotations are separate.
    raw = "".join(node.text or "" for node in element.findall("s:t", NS)
                  + element.findall("s:r/s:t", NS))
    # Excel quotes literal _xNNNN_ as _x005F_xNNNN_. Decode once, not recursively.
    return re.sub(r"_x([0-9a-fA-F]{4})_", lambda match: chr(int(match[1], 16)), raw)


def read_rows(workbook):
    with ZipFile(workbook) as archive:
        book = ET.fromstring(archive.read("xl/workbook.xml"))
        sheet = next((item for item in book.findall("s:sheets/s:sheet", NS)
                      if item.get("name") == "台词总表"), None)
        if sheet is None:
            raise ValueError("缺少工作表「台词总表」。")
        rels = ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
        target = next(link.attrib["Target"] for link in rels if link.get("Id") == sheet.get(REL_ID))
        sheet_path = posixpath.normpath(posixpath.join("xl", target)).lstrip("/")
        shared = []
        if "xl/sharedStrings.xml" in archive.namelist():
            shared = [cell_text(item) for item in ET.fromstring(archive.read("xl/sharedStrings.xml"))]
        data = ET.fromstring(archive.read(sheet_path))
        for row in data.findall("s:sheetData/s:row", NS):
            cells = {}
            for cell in row.findall("s:c", NS):
                col = re.fullmatch(r"([A-Z]+)[0-9]+", cell.attrib["r"])[1]
                value = cell.findtext("s:v", "", NS)
                if cell.find("s:f", NS) is not None:
                    raise ValueError(f"单元格 {cell.attrib['r']} 应填文字或顺序号，请勿使用公式。")
                if cell.get("t") == "s":
                    value = shared[int(value)]
                elif cell.get("t") == "inlineStr":
                    value = cell_text(cell.find("s:is", NS))
                cells[col] = value.replace("\r\n", "\n").replace("\r", "\n")
            if any(cells.values()):
                yield row.get("r"), cells


def compile_book(workbook):
    rows = iter(read_rows(workbook))
    _, first = next(rows, (None, {}))
    if len(first) < len(HEADERS) or any(list(first.values()).count(name) != 1 for name in HEADERS):
        raise ValueError("表头需要含有 " + "、".join(HEADERS))
    columns = [next(col for col in first if first[col] == name) for name in HEADERS]
    catalogs = {role: {} for role in HOSTS}
    for number, cells in rows:
        role, description, opening, reply, events, order = [cells.get(col, "") for col in columns]
        role = role.strip()
        if role not in HOSTS or not description.strip() or not opening.strip() or not re.fullmatch(r"[1-9][0-9]*", order.strip()):
            raise ValueError(f"第 {number} 行请检查角色、场景、首句和正整数顺序。")
        for event in events.split("|"):
            event = event.strip()
            if event not in HOSTS[role][1].split():
                raise ValueError(f"第 {number} 行没有对应的宿主事件 {role} / {event}。")
            pool = catalogs[role].setdefault(event, {})
            if event not in INTERACTIVE[role] and (reply.strip() or pool):
                raise ValueError(f"第 {number} 行的 {role} / {event} 是固定提示，只使用一条首句。")
            position = int(order)
            if position in pool:
                raise ValueError(f"第 {number} 行在 {role} / {event} 内与其他行顺序重复。")
            pool[position] = [opening, reply] if reply.strip() else [opening]
    for role, events in catalogs.items():
        missing = set(HOSTS[role][1].split()) - events.keys()
        if missing:
            raise ValueError(f"{role} 缺少事件 " + "、".join(sorted(missing)))
    return {role: {event: [pool[i] for i in sorted(pool)] for event, pool in sorted(events.items())}
            for role, events in catalogs.items()}


def sync(workbook=BOOK, root=HERE.parent, check=False):
    catalogs = compile_book(workbook)
    template = (HERE / "dialogue.template.js").read_text(encoding="utf-8")
    marker = "/*__CATALOG__*/ {}"
    if template.count(marker) != 1:
        raise ValueError("共享模板缺少唯一的台词插入位置。")
    stale = []
    pending = []
    replaced = []
    try:
        for role, catalog in catalogs.items():
            path = root / HOSTS[role][0]
            # Make embedded HTML script end tags inert, including in user-edited lines.
            payload = json.dumps(catalog, ensure_ascii=False, indent=2).replace("<", r"\u003c")
            source = template.replace(marker, payload).encode("utf-8")
            previous = path.read_bytes() if path.exists() else None
            if previous == source:
                continue
            stale.append(role)
            if not check:
                with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temp:
                    pending.append((Path(temp.name), path, previous))
                    temp.write(source)
        for temp, path, previous in pending:
            os.replace(temp, path)
            replaced.append((path, previous))
    except OSError:
        for path, previous in reversed(replaced):
            if previous is None:
                path.unlink(missing_ok=True)
            else:
                with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as backup:
                    backup.write(previous)
                try:
                    os.replace(backup.name, path)
                finally:
                    Path(backup.name).unlink(missing_ok=True)
        raise
    finally:
        for temp, _, _ in pending:
            temp.unlink(missing_ok=True)
    if check and stale:
        raise ValueError("以下角色的发布文件与表格不同，请运行一键同步台词：" + "、".join(stale))
    return catalogs


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="只核对三个发布文件")
    args = parser.parse_args()
    try:
        sync(check=args.check)
        print("三份对白已与台词总表一致。")
    except (OSError, BadZipFile, ET.ParseError, KeyError, ValueError) as error:
        sys.exit(f"台词同步失败：{error}")
