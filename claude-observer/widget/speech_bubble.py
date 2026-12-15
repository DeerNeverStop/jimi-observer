"""Native rendering of the shared Gemini thought bubble, in logical CSS pixels."""
import functools
import math

from PySide6 import QtCore, QtGui, QtWidgets
from win32_tracker import apply_no_activate_style


@functools.lru_cache(maxsize=8)
def background(alert, left, below, dpr):
    path = QtGui.QPainterPath()
    scene = QtWidgets.QGraphicsScene()
    group = QtWidgets.QGraphicsItemGroup()
    scene.addItem(group)
    border = QtGui.QColor("#d97706" if alert else "#293978")
    for x, y, rx, ry, weight in ((111,57,102,50,2), (150,116,11,7.5,1.6), (168,134,7,5,1.5)):
        center = QtCore.QPointF(222-x if left else x, 152-y if below else y)
        path.clear()
        path.addEllipse(center, rx, ry)
        item = QtWidgets.QGraphicsPathItem(path, group)
        item.setBrush(QtGui.QColor(255,255,255,245))
        item.setPen(QtGui.QPen(border, weight))
    shadow = QtWidgets.QGraphicsDropShadowEffect()
    shadow.setColor(QtGui.QColor(15,23,42,56))
    shadow.setOffset(0,8*dpr)
    shadow.setBlurRadius(20*dpr)
    group.setGraphicsEffect(shadow)
    canvas = QtGui.QPixmap(math.ceil(222*dpr), math.ceil(152*dpr))
    canvas.setDevicePixelRatio(dpr)
    canvas.fill(QtCore.Qt.GlobalColor.transparent)
    painter = QtGui.QPainter(canvas)
    painter.setRenderHint(QtGui.QPainter.RenderHint.Antialiasing)
    rect = QtCore.QRectF(0,0,222,152)
    scene.render(painter, rect, rect)
    painter.end()
    return canvas


@functools.lru_cache(maxsize=8)
def bubble_font(size, weight):
    # Selecting a CJK family directly avoids a system-wide fallback pass on the first Chinese line.
    # Qt still substitutes individual unsupported glyphs (including emoji).
    font = QtGui.QFont("Microsoft YaHei UI")
    font.setPixelSize(size)
    font.setWeight(weight)
    return font


def wrapped_rows(text, size, weight, width, maximum, color):
    font = bubble_font(size, weight)
    rows = []
    option = QtGui.QTextOption()
    option.setWrapMode(QtGui.QTextOption.WrapMode.WrapAtWordBoundaryOrAnywhere)
    for paragraph in text.splitlines():
        encoded = paragraph.encode("utf-16-le")
        layout = QtGui.QTextLayout(paragraph, font)
        layout.setTextOption(option)
        layout.beginLayout()
        while True:
            line = layout.createLine()
            if not line.isValid():
                break
            line.setLineWidth(width)
            # Qt indexes UTF-16 code units. Python slicing would split emoji/surrogate pairs.
            start = line.textStart()*2
            rows.append(encoded[start:start + line.textLength()*2].decode("utf-16-le").strip())
            if len(rows) > maximum:
                break
        layout.endLayout()
        if len(rows) > maximum:
            break
    if len(rows) > maximum:
        rows = rows[:maximum]
        fm = QtGui.QFontMetricsF(font)
        last = rows[-1]
        while last and fm.horizontalAdvance(last + "…") > width:
            last = last[:-1]
        rows[-1] = last + "…"
    return [(row, font, size*1.35, color) for row in rows]


class SpeechBubbleWindow(QtWidgets.QWidget):
    clicked = QtCore.Signal()

    def __init__(self):
        super().__init__(None, QtCore.Qt.WindowType.FramelessWindowHint |
                         QtCore.Qt.WindowType.Tool | QtCore.Qt.WindowType.WindowDoesNotAcceptFocus)
        self.setAttribute(QtCore.Qt.WidgetAttribute.WA_TranslucentBackground)
        self.setAttribute(QtCore.Qt.WidgetAttribute.WA_ShowWithoutActivating)
        self.body = self.title = self.footer = ""
        self._mode = "normal"
        self.left = self.below = False
        self._scale = 1
        self.motion = True
        self._timer = QtCore.QTimer(self)
        self._timer.setSingleShot(True)
        self._timer.timeout.connect(self.hide)
        self._remaining = 0
        self._animation = QtCore.QVariantAnimation(self)
        self._animation.setDuration(220)
        self._animation.setStartValue(0.)
        self._animation.setEndValue(1.)
        self._animation.valueChanged.connect(self.update)
        self._opening = False
        self._rows = []
        self._origins = []
        self.setFixedSize(222,152)

    def configure(self, scale, motion, left=None, below=None):
        scale = max(.65, min(1.6, scale)) if isinstance(scale,(float,int)) and math.isfinite(scale) else 1
        if (left is None or (left, below) == (self.left, self.below)) and self._scale == scale and motion == self.motion:
            return
        if left is not None:
            self.left, self.below = left, below
        if scale != self._scale:
            self._scale = scale
            self.setFixedSize(round(222*scale),round(152*scale))
        if not motion:
            self._animation.stop()
        self.motion = motion
        self.update()

    def showEvent(self, event):
        super().showEvent(event)
        apply_no_activate_style(int(self.winId()))

    def show_bubble(self, title, body, footer="", mode="normal", auto_hide_ms=8000, click_through=False):
        was_visible = self.isVisible()
        self._mode = mode
        self.body = body
        self.title, self.footer = (title, footer) if mode == "alert" else ("","")
        self.setWindowFlag(QtCore.Qt.WindowType.WindowTransparentForInput, click_through)
        self.setAttribute(QtCore.Qt.WidgetAttribute.WA_TransparentForMouseEvents, click_through)
        self.setAccessibleName(self.title or "对白")
        self.setAccessibleDescription("\n".join(filter(None,(self.title, self.body, self.footer))))
        bold = QtGui.QFont.Weight.Bold
        if mode == "alert":
            self._rows = wrapped_rows(self.title,11,bold,152,1,"#92400e")
            self._rows += wrapped_rows(body,12,bold,158,2,"#714012")
            self._rows += wrapped_rows(footer,10,QtGui.QFont.Weight.DemiBold,146,1,"#936024")
        else:
            self._rows = wrapped_rows(body,13,QtGui.QFont.Weight.ExtraBold,158,3,"#33418c")
        # Center the visible ink. Full-width Chinese punctuation and brackets often
        # leave several unused pixels on just one side of a centered text run.
        self._origins = []
        bounds = QtCore.QRectF()
        y = 0.
        for row, font, height, _ in self._rows:
            metrics = QtGui.QFontMetricsF(font)
            ink = metrics.tightBoundingRect(row)
            baseline = QtCore.QPointF(111-ink.center().x(), y + (height+metrics.ascent()-metrics.descent())/2)
            self._origins.append(baseline)
            bounds = bounds.united(ink.translated(baseline))
            y += height
        for origin in self._origins:
            origin.setY(origin.y()-bounds.center().y())
        self._opening = not was_visible
        self._animation.stop()
        if self.motion:
            self._animation.setDuration(220 if self._opening else 120)
            self._animation.start()
        self.show()
        # Qt's Windows plugin can leave WS_EX_TRANSPARENT set when the next
        # ordinary bubble reuses an approval HWND. Restore its native input.
        apply_no_activate_style(int(self.winId()), click_through)
        self.update()
        self._timer.stop()
        self._remaining = auto_hide_ms
        if auto_hide_ms > 0 and (click_through or not self.underMouse()):
            self._timer.start(auto_hide_ms)

    def enterEvent(self,event):
        if self._mode != "alert" and self._timer.isActive():
            self._remaining = max(1,self._timer.remainingTime())
            self._timer.stop()
        super().enterEvent(event)

    def leaveEvent(self,event):
        if self._mode != "alert" and self._remaining > 0 and not self._timer.isActive() and self.isVisible():
            self._timer.start(self._remaining)
        super().leaveEvent(event)

    def hideEvent(self,event):
        self._remaining = 0
        self._timer.stop()
        self._animation.stop()
        super().hideEvent(event)

    def mousePressEvent(self,event):
        if self._mode == "alert":
            return
        if event.button() == QtCore.Qt.MouseButton.LeftButton:
            self.clicked.emit()
        elif event.button() == QtCore.Qt.MouseButton.RightButton:
            self.hide()

    def paintEvent(self,event):
        painter = QtGui.QPainter(self)
        painter.setRenderHints(QtGui.QPainter.RenderHint.Antialiasing | QtGui.QPainter.RenderHint.SmoothPixmapTransform)
        painter.scale(self.width()/222,self.height()/152)
        progress = self._animation.currentValue() if self._animation.state() == QtCore.QAbstractAnimation.State.Running else 1.
        if self._opening and progress < 1:
            # CSS cubic-bezier(.34,1.4,.64,1)
            curve = QtCore.QEasingCurve(QtCore.QEasingCurve.Type.BezierSpline)
            curve.addCubicBezierSegment(QtCore.QPointF(.34,1.4), QtCore.QPointF(.64,1), QtCore.QPointF(1,1))
            t = curve.valueForProgress(progress)
            x, y = (53 if self.left else 169), (6 if self.below else 146)
            painter.translate(x,y+(1-t)*(-8 if self.below else 8))
            painter.scale(.92+.08*t,.92+.08*t)
            painter.translate(-x,-y)
            painter.setOpacity(min(1,progress*220/200))
        art = background(self._mode == "alert", self.left, self.below, round(self.devicePixelRatioF()*self._scale,2))
        painter.drawPixmap(QtCore.QRectF(0,0,222,152), art, QtCore.QRectF(art.rect()))
        if not self._opening:
            painter.setOpacity(progress)
        center = QtCore.QPointF(0,95 if self.below else 57)
        # Snap the horizontal baseline onto device pixels at rest. Half-pixel origins
        # otherwise shift hinted CJK strokes and punctuation between Qt versions.
        pixels = self.devicePixelRatioF() * self.width() / 222
        for (row, font, _, color), origin in zip(self._rows, self._origins):
            painter.setFont(font)
            painter.setPen(QtGui.QColor(color))
            position = center + origin
            position.setX(math.floor(position.x()*pixels + .5)/pixels)
            painter.drawText(position, row)
