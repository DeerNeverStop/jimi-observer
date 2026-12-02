"""Rebuild the packaged status-bar glyphs and hover portraits from the three existing mascots.

Run with Python, Pillow and fontTools. The installed VSIX needs none of them.
"""
from io import BytesIO
from pathlib import Path

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import newTable
from fontTools.ttLib.tables.sbixGlyph import Glyph
from fontTools.ttLib.tables.sbixStrike import Strike
from PIL import Image, ImageChops, ImageFilter


HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
SOURCES = {
    "codex": "codex-observer/assets/frames/idle.png",
    "claude": "claude-observer/assets/frames/idle.png",
    "gemini": "gemini-observer/assets/frames/idle.webp",
}
GRID = 40
UNITS = 1000
BASELINE = 62


def glyph(mask):
    pen = TTGlyphPen(None)
    scale = UNITS // GRID
    for y in range(GRID):
        start = None
        for x in range(GRID + 1):
            if x < GRID and mask.getpixel((x, y)):
                if start is None:
                    start = x
            elif start is not None:
                left, right = start * scale, x * scale
                top = (GRID - y) * scale - BASELINE
                pen.moveTo((left, top))
                pen.lineTo((right, top))
                pen.lineTo((right, top - scale))
                pen.lineTo((left, top - scale))
                pen.closePath()
                start = None
    return pen.glyph()


def build():
    cmap = {}
    glyphs = {".notdef": TTGlyphPen(None).glyph()}
    bitmaps = newTable("sbix")
    for size in (16, 20, 24, 32, 40, 48, 64):
        bitmaps.strikes[size] = Strike(ppem=size)
    for index, (role, source) in enumerate(SOURCES.items(), start=1):
        with Image.open(ROOT / source) as original:
            # The image in the hover has intrinsic dimensions, so no HTML or network is needed.
            art = original.convert("RGBA")
            art.resize((96, 96), Image.Resampling.LANCZOS).save(HERE / f"{role}.png", optimize=True)
            tile = art.resize((GRID, GRID), Image.Resampling.LANCZOS)
        for size, strike in bitmaps.strikes.items():
            data = BytesIO()
            art.resize((size, size), Image.Resampling.LANCZOS).save(data, format="PNG")
            strike.glyphs[role] = Glyph(glyphName=role, originOffsetX=0, originOffsetY=-round(size / 16),
                                        graphicType="png ", imageData=data.getvalue())
        # Hosts that only draw monochrome product icons retain each character's outline and ink.
        opaque = tile.getchannel("A").point(lambda a: 255 if a >= 112 else 0)
        outline = ImageChops.subtract(opaque, opaque.filter(ImageFilter.MinFilter(3)))
        ink = tile.convert("L").point(lambda light: 255 if light < 105 else 0)
        cmap[0xE000 + index] = role
        glyphs[role] = glyph(ImageChops.lighter(outline, ImageChops.darker(ink, opaque)))
    font = FontBuilder(UNITS, isTTF=True)
    font.setupGlyphOrder(list(glyphs))
    font.setupCharacterMap(cmap)
    font.setupGlyf(glyphs)
    font.setupHorizontalMetrics({name: (UNITS, min((p[0] for p in getattr(g, "coordinates", ())), default=0))
                                 for name, g in glyphs.items()})
    font.setupHorizontalHeader(ascent=UNITS - BASELINE, descent=-BASELINE)
    font.setupNameTable({"familyName": "Jimi Companions", "styleName": "Regular"})
    font.setupOS2(sTypoAscender=UNITS - BASELINE, sTypoDescender=-BASELINE, usWinAscent=UNITS - BASELINE, usWinDescent=BASELINE)
    font.setupPost()
    font.font["sbix"] = bitmaps
    font.font.recalcTimestamp = False
    font.font["head"].created = font.font["head"].modified = 3850070400
    font.font.flavor = "woff"
    font.save(HERE / "characters.woff")


if __name__ == "__main__":
    build()
