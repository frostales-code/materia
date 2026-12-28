"""Decode AutoCAD text before stripping formatting and ranking room labels."""
import re

from ezdxf.lldxf.encoding import decode_dxf_unicode, decode_mif_to_unicode
from ezdxf.tools.text import plain_mtext

ROOM = re.compile(
    r"厅|卧|室|房|间|厨|卫|台|走廊|过道|玄关|书斋|衣帽|大堂|前台|接待|餐区|茶水|储藏|库|"
    r"\b(?:bedroom|living|dining|lounge|bathroom|hall|office|room|kitchen|lobby|studio|storage|corridor|wc)\b",
    re.I,
)
ANNOTATION = re.compile(
    r"^(?:[+\-±ΦØφ∅▽\d.,°'\"×x*/:：\s]+(?:mm|cm|m|m[²2]|㎡|%|米|平方米)?|"
    r"(?:H|EL|FL|FFL|TOS|标高|层高|净高|面积|尺寸|高程|吊顶|设备|DN|[a-z]{1,6})[\s:=.±+\-]*\d[\w.+×\- /²㎡]*)$",
    re.I,
)


def clean_text(raw: str) -> str:
    if not raw or len(raw) > 4096:
        return ""
    try:
        decoded = decode_mif_to_unicode(decode_dxf_unicode(raw))
    except (ValueError, UnicodeError, LookupError):
        return ""
    # DXF can contain a UTF-16 surrogate pair encoded as two escapes.
    decoded = decoded.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")
    lines = plain_mtext(decoded).splitlines()
    if lines and re.match(r"^FL-\d+ \| ", lines[0]):  # exported AURORA_ROOM_TAG
        lines = [lines[0].split(" | ")[1]]
    text = " ".join(" ".join(lines).split())
    if (len(text) > 48 or not text.isprintable() or "�" in text or ANNOTATION.fullmatch(text)
            or not re.search(r"[^\W\d_]", text) or re.search(r"\\[UM]\+", text)):
        return ""
    return text


def label_rank(label, center):
    x, y, text = label
    return (not ROOM.search(text), (x-center[0])**2 + (y-center[1])**2, len(text), text)


def label_point(entity):
    if entity.dxftype() == "MTEXT":
        return entity.dxf.insert  # MTEXT specifies a WCS anchor.
    anchor = entity.dxf.insert
    if entity.dxf.halign or entity.dxf.valign:
        anchor = entity.dxf.get("align_point", anchor)
    return entity.ocs().to_wcs(anchor)
