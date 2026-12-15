"""Claude-chan Native-Fused Transparent Companion Widget for Claude Desktop (PySide6)."""
from __future__ import annotations

import argparse
import atexit
import ctypes
import http.client
import json
import math
import os
import queue
import random
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import weakref
import winreg
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

from PySide6 import QtCore, QtGui, QtWidgets

from dialogue_client import Dialogue
from feedback import Feedback
from speech_bubble import SpeechBubbleWindow
from win32_tracker import (
    EVENT_OBJECT_LOCATIONCHANGE,
    EVENT_OBJECT_REORDER,
    EVENT_SYSTEM_FOREGROUND,
    EVENT_SYSTEM_MINIMIZEEND,
    EVENT_SYSTEM_MINIMIZESTART,
    EVENT_SYSTEM_MOVESIZEEND,
    EVENT_SYSTEM_MOVESIZESTART,
    Win32ClaudeTracker,
    any_claude_process_alive,
    apply_no_activate_style,
    get_window_dpr,
    get_window_phys_rect,
)

PROJECT_ROOT = Path(__file__).resolve().parent.parent
ASSETS_DIR = PROJECT_ROOT / "assets"
FRAMES_DIR = ASSETS_DIR / "frames"
SERVER_SCRIPT = PROJECT_ROOT / "server" / "http_server.cjs"
DEFAULT_PET_SIZE = 116
DEFAULT_BUBBLE_SECONDS = 8
FRAMES = ("idle", "think", "strict", "shy", "proud", "tsundere", "tired", "dizzy", "dead", "revived")
QUOTA_FRAMES = {"quotaLow": "dizzy", "quotaEmpty": "dead"}
EXIT_ALREADY_RUNNING = 3  # must match WIDGET_EXIT_ALREADY_RUNNING in server/mcp_server.cjs


def bezier(x1: float, y1: float, x2: float, y2: float) -> QtCore.QEasingCurve:
    curve = QtCore.QEasingCurve(QtCore.QEasingCurve.Type.BezierSpline)
    curve.addCubicBezierSegment(QtCore.QPointF(x1, y1), QtCore.QPointF(x2, y2), QtCore.QPointF(1, 1))
    return curve


EASE_OUT = bezier(0, 0, .58, 1)
EASE_IN_OUT = bezier(.42, 0, .58, 1)
RELEASE_CURVE = bezier(.34, 1.56, .64, 1)
PARTICLE_CURVE = bezier(.22, 1, .36, 1)


def motion_enabled() -> bool:
    enabled = ctypes.c_int(1)
    ctypes.windll.user32.SystemParametersInfoW(0x1042, 0, ctypes.byref(enabled), 0)
    return bool(enabled.value)


def working_motion_sample(cycle: float, size: float) -> tuple[float, float]:
    """0.68s Q-elastic working bounce matching Codex SpriteMotion and Gemini gnNekoEat."""
    u = cycle % 1.0
    y1 = 0.98 - 1.0 / size
    y2 = 1.02 + 2.0 / size
    if u < 0.35:
        t = EASE_IN_OUT.valueForProgress(u / 0.35)
        return 1.0 + 0.02 * t, 1.0 + (y1 - 1.0) * t
    if u < 0.70:
        t = EASE_IN_OUT.valueForProgress((u - 0.35) / 0.35)
        return 1.02 - 0.03 * t, y1 + (y2 - y1) * t
    t = EASE_IN_OUT.valueForProgress((u - 0.70) / 0.30)
    return 0.99 + 0.01 * t, y2 + (1.0 - y2) * t


class PokeMotion:
    """A bottom-anchored press around an independently animated portrait."""
    def __init__(self) -> None:
        self.phase = ""
        self.started = 0.0
        self.from_scale = (1.0, 1.0)

    def start(self, phase: str) -> None:
        now = time.monotonic()
        outer_x, outer_y, inner_x, inner_y, _, _ = self.sample(now)
        self.from_scale = (outer_x * inner_x, outer_y * inner_y)
        self.started = now
        self.phase = phase

    def sample(self, now: float) -> tuple[float, float, float, float, float, float]:
        """Outer scale, portrait scale, rotation in degrees, vertical offset in logical pixels."""
        elapsed = max(0.0, now - self.started)
        x, y = self.from_scale
        if self.phase == "press":
            t = EASE_OUT.valueForProgress(min(1.0, elapsed / .070))
            return (x + (1.06 - x)*t, y + (.87 - y)*t, 1, 1, 0, 0)
        if (self.phase == "poke" and elapsed < .380) or (self.phase == "combo" and elapsed < 2.2):
            t = RELEASE_CURVE.valueForProgress(min(1.0, elapsed / .240))
            x, y = x + (1 - x)*t, y + (1 - y)*t
            if self.phase == "combo":
                cycle = (elapsed % .550) / .550
                t = EASE_IN_OUT.valueForProgress(1 - abs(2 * cycle - 1))
                return (x, y, 1, 1, -1 + 2.5*t, -3*t)
            progress = elapsed / .380
            if progress < .45:
                t = EASE_OUT.valueForProgress(progress / .45)
                return (x, y, 1.04 - .07*t, .94 + .10*t, -2 + 4*t, 0)
            t = EASE_OUT.valueForProgress((progress - .45) / .55)
            return (x, y, .97 + .03*t, 1.04 - .04*t, 2 - 2*t, 0)
        self.phase = ""
        return (1, 1, 1, 1, 0, 0)


def integrated_suite() -> Optional[Path]:
    # Installed bundles live in <home>/releases/<release>/claude. A standalone source
    # checkout can coexist with that bundle and keeps its own audio preferences.
    releases = PROJECT_ROOT.parent.parent
    if releases.name.lower() == "releases" and (releases.parent / "overview.cjs").is_file():
        return releases.parent
    return None


def rage_mode_file() -> Path:
    local = os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local"
    root = os.environ.get("JIMI_OBSERVER_HOME") or integrated_suite() or Path(local) / "JimiObserver"
    return Path(root) / "preferences" / "claude-rage.enabled"


def get_state_dir() -> Path:
    env_dir = os.environ.get("CLAUDE_OBSERVER_DATA_DIR", "").strip()
    if env_dir:
        return Path(env_dir)
    local_app = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    return Path(local_app) / "claude-observer"


def is_windows_dark_mode() -> bool:
    """Detect Windows app dark theme so UI blends natively with Claude Desktop."""
    try:
        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
        ) as key:
            val, _ = winreg.QueryValueEx(key, "AppsUseLightTheme")
            return int(val) == 0
    except Exception:
        return True


def theme_palette(dark: bool) -> dict[str, str]:
    if dark:
        return {
            "bg": "#21211F",
            "card": "#2A2A27",
            "soft": "#33322E",
            "hover": "#3D3B36",
            "border": "rgba(217, 119, 87, 0.34)",
            "border_subtle": "rgba(255, 255, 255, 0.09)",
            "text": "#ECEAE4",
            "muted": "#A8A29A",
            "accent": "#D97757",
            "accent_hover": "#E58767",
            "badge_bg": "rgba(217, 119, 87, 0.20)",
            "badge_fg": "#F0A084",
            "track": "#3A3834",
            "hm0": "#32302C",
            "hm1": "#5B3829",
            "hm2": "#8B4D34",
            "hm3": "#C26946",
            "hm4": "#EC8F6A",
            "hm_today": "#F6D8C8",
        }
    return {
        "bg": "#FAF6F1",
        "card": "#FFFFFF",
        "soft": "#F4ECE3",
        "hover": "#ECDAC9",
        "border": "rgba(184, 88, 56, 0.24)",
        "border_subtle": "rgba(154, 92, 56, 0.16)",
        "text": "#2C211B",
        "muted": "#7A6052",
        "accent": "#D97757",
        "accent_hover": "#C56343",
        "badge_bg": "rgba(217, 119, 87, 0.15)",
        "badge_fg": "#B85838",
        "track": "#EFE4DA",
        "hm0": "#EFE6DC",
        "hm1": "#F7D4BE",
        "hm2": "#EEAA83",
        "hm3": "#DF7D53",
        "hm4": "#B64E2A",
        "hm_today": "#5A2D18",
    }


def fmt_tokens(n: Any) -> str:
    try:
        v = float(n or 0)
    except Exception:
        return "0"
    if v >= 1e9:
        return f"{v / 1e9:.2f}B"
    if v >= 1e6:
        return f"{v / 1e6:.2f}M"
    if v >= 1e3:
        return f"{v / 1e3:.1f}K"
    return str(int(round(v)))


def fmt_countdown(target_ms: Any) -> str:
    if not target_ms:
        return ""
    diff = float(target_ms) - time.time() * 1000.0
    if diff <= 0:
        return "即将重置"
    mins = int(diff // 60000)
    d = mins // 1440
    h = (mins % 1440) // 60
    m = mins % 60
    if d > 0:
        return f"{d}d{h}h重置"
    if h > 0:
        return f"{h}h{m}m重置"
    return f"{m}m重置"


@dataclass(frozen=True)
class QuotaSample:
    remaining: float
    sampled: float
    expires: float


def quota_samples(status: Optional[dict[str, Any]]) -> dict[str, QuotaSample]:
    quota = (status or {}).get("quota") or {}
    samples = {}
    if not isinstance(quota, dict):
        return samples
    now_ms = time.time() * 1000
    for window in ("fiveHour", "weekly"):
        pct = quota.get(f"{window}RemainingPct")
        sampled = quota.get(f"{window}SampleAt")
        expires = quota.get(f"{window}ValidUntilMs")
        if (all(type(value) in (int, float) and math.isfinite(value) for value in (pct, sampled, expires))
                and 0 <= pct <= 100 and 0 < sampled <= now_ms < expires):
            samples[window] = QuotaSample(pct, sampled, expires)
    return samples


def quota_band(status: Optional[dict[str, Any]]) -> Optional[str]:
    samples = quota_samples(status)
    if not samples:
        return None
    lowest = min(sample.remaining for sample in samples.values())
    if lowest == 0:
        return "quotaEmpty"
    return "quotaLow" if lowest < 20 else "normal"


class QuotaRevival:
    def __init__(self):
        self.context = None
        self.latest: dict[str, QuotaSample] = {}
        self.spent: dict[str, QuotaSample] = {}
        self.confirmed: dict[str, QuotaSample] = {}
        self.pending_until = 0.
        self.pose_until = 0.
        self.reply_until = 0.

    def observe(self, status, watching):
        status = status or {}
        quota = status.get("quota") or {}
        source = quota.get("sourcePath") if isinstance(quota, dict) else None
        chat = (status.get("activeConv") or {}).get("id")
        context = (chat,source) if isinstance(chat,str) and chat and isinstance(source,str) and source else None
        if context != self.context:
            self.context = context
            self.latest.clear()
            self.spent.clear()
            self.cancel()
        if context is None:
            return

        samples = quota_samples(status)
        # An out-of-order or edited record cannot re-arm a previously consumed reset.
        for window, sample in samples.items():
            prior = self.latest.get(window)
            if prior and (sample.sampled < prior.sampled or
                          (sample.sampled == prior.sampled and sample != prior)):
                self.cancel()
                return
        self.latest.update(samples)
        zero = {window:sample for window,sample in samples.items() if sample.remaining == 0}
        if zero:
            self.cancel()
            if watching or self.spent:
                self.spent.update(zero)
            return
        if self.confirmed and not self.still_positive(samples):
            self.cancel()
        if not self.spent:
            return
        # Window expiry alone is only an estimate. Each depleted limiter needs
        # a newer positive observation whose desktop-derived window end advanced.
        for window, spent in self.spent.items():
            current = samples.get(window)
            if not current or current.sampled <= spent.sampled or current.expires <= spent.expires:
                return
        self.confirmed = {window:samples[window] for window in self.spent}
        self.spent.clear()
        self.pending_until = time.monotonic() + 8.

    def still_positive(self, samples):
        return (all(sample.remaining > 0 for sample in samples.values()) and
                all(window in samples and samples[window].sampled >= seen.sampled
                    for window,seen in self.confirmed.items()))

    def cancel(self):
        self.confirmed.clear()
        self.pending_until = self.pose_until = self.reply_until = 0.

    def applies(self, status):
        return bool(self.confirmed) and self.still_positive(quota_samples(status))

    def active(self, status):
        return self.pose_until > time.monotonic() and self.applies(status)

    def start(self):
        if self.pending_until <= time.monotonic():
            return False
        self.pending_until = 0.
        now = time.monotonic()
        self.pose_until = now + 5.
        self.reply_until = now + 8.
        return True


def acquire_single_instance_mutex(
    mutex_name: str = "Local\\ClaudeObserverWidgetSingleInstanceV1",
) -> Optional[int]:
    kernel32 = ctypes.windll.kernel32
    handle = kernel32.CreateMutexW(None, False, mutex_name)
    err = kernel32.GetLastError()
    if err == 183:  # ERROR_ALREADY_EXISTS
        if handle:
            kernel32.CloseHandle(handle)
        return None
    return int(handle)


def is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    SYNCHRONIZE = 0x00100000
    WAIT_TIMEOUT = 0x00000102
    kernel32 = ctypes.windll.kernel32
    h = kernel32.OpenProcess(SYNCHRONIZE, False, int(pid))
    if not h:
        return False
    try:
        return int(kernel32.WaitForSingleObject(h, 0)) == WAIT_TIMEOUT
    finally:
        kernel32.CloseHandle(h)


class LocalServerBridge:
    """Manages connection to (or spawns) the local Node.js telemetry HTTP server."""

    def __init__(self) -> None:
        self.state_dir = get_state_dir()
        self.info_path = self.state_dir / "server_info.json"
        self.port: int = 0
        self.token: str = ""
        self._proc: Optional[subprocess.Popen[Any]] = None
        self._owns_server: bool = False
        self._tls = threading.local()

    def _close_conn(self) -> None:
        conn = getattr(self._tls, "conn", None)
        if conn is not None:
            self._tls.conn = None
            try:
                conn.close()
            except Exception:
                pass

    def _request_json(
        self, method: str, path: str, body: Optional[bytes] = None, timeout: float = 2.5
    ) -> Optional[dict[str, Any]]:
        if not self.port or not self.token:
            return None
        headers = {"X-Observer-Token": self.token, "Connection": "keep-alive"}
        if body is not None:
            headers["Content-Type"] = "application/json"
            headers["Content-Length"] = str(len(body))
        for attempt in range(2):
            conn: Optional[http.client.HTTPConnection] = getattr(self._tls, "conn", None)
            if conn is None or getattr(self._tls, "port", 0) != self.port:
                self._close_conn()
                conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
                self._tls.conn = conn
                self._tls.port = self.port
            else:
                conn.timeout = timeout
            try:
                if conn.sock is not None:
                    conn.sock.settimeout(timeout)
                conn.request(method, path, body=body, headers=headers)
                resp = conn.getresponse()
                raw = resp.read()
                if 200 <= resp.status < 300:
                    return json.loads(raw.decode("utf-8"))
                return None
            except Exception:
                self._close_conn()
                if attempt == 1:
                    return None
        return None

    def _read_server_info(self) -> Optional[dict[str, Any]]:
        try:
            data = json.loads(self.info_path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get("port") and data.get("token"):
                return data
        except Exception:
            pass
        return None

    def _probe_health(self, port: int, token: str) -> bool:
        try:
            req = urllib.request.Request(
                f"http://127.0.0.1:{port}/api/health",
                headers={"X-Observer-Token": token},
                method="GET",
            )
            with urllib.request.urlopen(req, timeout=1.2) as resp:
                return resp.status == 200
        except Exception:
            return False

    def ensure_started(self) -> bool:
        info = self._read_server_info()
        # A server whose widget has died exits within seconds (it watches --parent-pid), so it is not reused.
        owner = int((info or {}).get("ownerPid") or 0)
        orphaned = owner > 0 and owner != os.getpid() and not is_pid_alive(owner)
        if info and not orphaned and self._probe_health(int(info["port"]), str(info["token"])):
            self.port = int(info["port"])
            self.token = str(info["token"])
            self._owns_server = False
            return True

        node_exe = os.environ.get("CLAUDE_OBSERVER_NODE_EXE", "node")
        creationflags = 0x08000000 if os.name == "nt" else 0
        try:
            self._proc = subprocess.Popen(
                [node_exe, str(SERVER_SCRIPT), "--parent-pid", str(os.getpid())],
                cwd=str(PROJECT_ROOT),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=creationflags,
            )
            self._owns_server = True
        except Exception:
            return False

        deadline = time.time() + 8.0
        pause = 0.025
        while time.time() < deadline:
            time.sleep(pause)
            pause = min(0.18, pause * 1.6)
            info = self._read_server_info()
            if info and int(info.get("ownerPid") or 0) in (0, os.getpid()) and \
                    self._probe_health(int(info["port"]), str(info["token"])):
                self.port = int(info["port"])
                self.token = str(info["token"])
                return True
        # The widget is about to exit with an error; do not leave the server it started behind.
        try:
            self._proc.terminate()
        except Exception:
            pass
        self._proc = None
        self._owns_server = False
        return False

    def get_json(self, path: str, timeout: float = 2.5) -> Optional[dict[str, Any]]:
        return self._request_json("GET", path, None, timeout=timeout)

    def post_json(self, path: str, payload: dict[str, Any], timeout: float = 2.5) -> Optional[dict[str, Any]]:
        try:
            raw = json.dumps(payload).encode("utf-8")
        except Exception:
            return None
        return self._request_json("POST", path, raw, timeout=timeout)

    def dashboard_url(self, fragment: str = "") -> str:
        frag = f"#{fragment}" if fragment else ""
        return f"http://127.0.0.1:{self.port}/ui.html{frag}"

    @staticmethod
    def _try_send_panel_pipe(pipe_name: str) -> bool:
        try:
            with open(pipe_name, "r+b", buffering=0) as pipe:
                pipe.write(b'{"op":"open","host":"claude","thread":null}\n')
                reply = pipe.read(512)
                return b'"ok":true' in reply
        except OSError:
            return False

    def open_shared_overview(self) -> Optional[bool]:
        """True if launched, False for standalone installs, None for an incomplete shared install."""
        local = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        root = integrated_suite() or Path(os.environ.get("JIMI_OBSERVER_HOME") or Path(local) / "JimiObserver")
        launcher = root / "overview.cjs"
        if not launcher.is_file():
            if (root / "active.json").is_file() or PROJECT_ROOT.is_relative_to(root / "releases"):
                return None
            return False
        if not root.is_absolute():
            return None
        node = os.environ.get("CLAUDE_OBSERVER_NODE_EXE")
        if not node:
            try:
                node = json.loads((self.state_dir / "runtime.json").read_text(encoding="utf-8")).get("node")
            except (OSError, ValueError, AttributeError):
                return None
        if not isinstance(node, str) or not Path(node).is_absolute() or not Path(node).is_file():
            return None

        if os.name == "nt":
            try:
                key_file = root / "instance.key"
                if key_file.is_file():
                    key = key_file.read_text(encoding="utf-8").strip()
                    if len(key) == 48 and all(c in "0123456789abcdef" for c in key):
                        pipe_name = f"\\\\.\\pipe\\jimi-panel-{key}"
                        if ctypes.windll.kernel32.WaitNamedPipeW(ctypes.c_wchar_p(pipe_name), 40):
                            def _fast_open() -> None:
                                if self._try_send_panel_pipe(pipe_name):
                                    return
                                try:
                                    p = subprocess.Popen(
                                        [node, str(launcher), "--open", "claude"],
                                        cwd=str(root),
                                        creationflags=subprocess.CREATE_NO_WINDOW,
                                        stdin=subprocess.DEVNULL,
                                        stdout=subprocess.DEVNULL,
                                        stderr=subprocess.DEVNULL,
                                    )
                                    p.wait()
                                except OSError:
                                    pass
                            threading.Thread(target=_fast_open, daemon=True).start()
                            return True
            except OSError:
                pass

        try:
            process = subprocess.Popen([node, str(launcher), "--open", "claude"], cwd=str(root),
                                       creationflags=subprocess.CREATE_NO_WINDOW,
                                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError:
            return None
        threading.Thread(target=process.wait, daemon=True).start()
        return True

    def shutdown_if_owned(self) -> None:
        if self._owns_server and self.port and self.token:
            self.post_json("/api/shutdown", {}, timeout=1.0)
            if self._proc and self._proc.poll() is None:
                try:
                    self._proc.wait(timeout=1.5)
                except Exception:
                    try:
                        self._proc.terminate()
                    except Exception:
                        pass


@dataclass
class Particle:
    x: float
    y: float
    started: float
    glyph: str
    color: QtGui.QColor


class DetailCardPopup(QtWidgets.QWidget):
    """Right-click Claude-native glassmorphic telemetry card (pure in-window plugin, no tray or standalone mode)."""

    open_dashboard = QtCore.Signal(str)
    copy_handoff = QtCore.Signal()
    open_settings = QtCore.Signal()
    collapse_in_window = QtCore.Signal()

    def __init__(self, dark: bool, dialogue: Dialogue) -> None:
        super().__init__(
            None,
            QtCore.Qt.WindowType.FramelessWindowHint
            | QtCore.Qt.WindowType.WindowStaysOnTopHint
            | QtCore.Qt.WindowType.Popup,
        )
        self.setAttribute(QtCore.Qt.WidgetAttribute.WA_TranslucentBackground, True)
        self.setFixedWidth(308)
        self._dark = dark
        self.dialogue = dialogue
        pal = theme_palette(dark)

        root = QtWidgets.QVBoxLayout(self)
        root.setContentsMargins(16, 14, 16, 14)
        root.setSpacing(8)

        hdr = QtWidgets.QHBoxLayout()
        self._title_lbl = QtWidgets.QLabel("克劳德大小姐观察卡")
        self._title_lbl.setStyleSheet(f"font-weight:800; font-size:13.5px; color:{pal['text']};")
        self._badge_lbl = QtWidgets.QLabel(self.dialogue.first("statusIdle"))
        self._badge_lbl.setStyleSheet(
            f"font-size:11px; font-weight:700; color:{pal['badge_fg']}; background:{pal['badge_bg']};"
            "border-radius:9px; padding:2px 8px;"
        )
        hdr.addWidget(self._title_lbl)
        hdr.addStretch(1)
        hdr.addWidget(self._badge_lbl)
        root.addLayout(hdr)

        self._conv_lbl = QtWidgets.QLabel("等待读取 Claude 会话…")
        self._conv_lbl.setWordWrap(True)
        self._conv_lbl.setStyleSheet(f"font-size:11.5px; color:{pal['muted']};")
        root.addWidget(self._conv_lbl)

        self._bars: dict[str, tuple[QtWidgets.QLabel, QtWidgets.QProgressBar]] = {}
        for key, label in (
            ("ctx", "上下文占用"),
            ("fh", "5 小时剩余额度"),
            ("wk", "7 天剩余额度"),
        ):
            row = QtWidgets.QHBoxLayout()
            l1 = QtWidgets.QLabel(label)
            l1.setStyleSheet(f"font-size:11.5px; color:{pal['muted']}; font-weight:600;")
            l2 = QtWidgets.QLabel("--")
            l2.setStyleSheet(f"font-size:11.5px; color:{pal['text']}; font-weight:700;")
            row.addWidget(l1)
            row.addStretch(1)
            row.addWidget(l2)
            root.addLayout(row)

            bar = QtWidgets.QProgressBar()
            bar.setRange(0, 100)
            bar.setValue(0)
            bar.setTextVisible(False)
            bar.setFixedHeight(7)
            bar.setStyleSheet(
                f"QProgressBar {{ background:{pal['track']}; border-radius:3px; border:none; }}"
                "QProgressBar::chunk { background:qlineargradient(x1:0,y1:0,x2:1,y2:0, stop:0 #D97757, stop:1 #E8A252); border-radius:3px; }"
            )
            root.addWidget(bar)
            self._bars[key] = (l2, bar)

        self._meta_lbl = QtWidgets.QLabel("")
        self._meta_lbl.setWordWrap(True)
        self._meta_lbl.setStyleSheet(
            f"font-size:11px; color:{pal['muted']}; background:{pal['soft']}; border-radius:10px; padding:7px 9px;"
        )
        root.addWidget(self._meta_lbl)

        btn_style = (
            f"QPushButton {{ background:{pal['soft']}; color:{pal['text']}; border:1px solid {pal['border_subtle']};"
            "border-radius:9px; padding:6px 8px; font-size:11.5px; font-weight:600; }"
            f"QPushButton:hover {{ background:{pal['hover']}; border-color:#D97757; }}"
        )
        grid = QtWidgets.QGridLayout()
        grid.setSpacing(6)
        b_obs = QtWidgets.QPushButton("📊 深度观察窗")
        b_hm = QtWidgets.QPushButton("🗓️ 每日热力图")
        b_ho = QtWidgets.QPushButton("📋 复制交接词")
        b_set = QtWidgets.QPushButton("⚙️ 挂件设置")
        for b in (b_obs, b_hm, b_ho, b_set):
            b.setStyleSheet(btn_style)
            b.setCursor(QtCore.Qt.CursorShape.PointingHandCursor)

        b_obs.clicked.connect(lambda: (self.hide(), self.open_dashboard.emit("overview")))
        b_hm.clicked.connect(lambda: (self.hide(), self.open_dashboard.emit("heatmap")))
        b_ho.clicked.connect(lambda: (self.hide(), self.copy_handoff.emit()))
        b_set.clicked.connect(lambda: (self.hide(), self.open_settings.emit()))

        grid.addWidget(b_obs, 0, 0)
        grid.addWidget(b_hm, 0, 1)
        grid.addWidget(b_ho, 1, 0)
        grid.addWidget(b_set, 1, 1)
        root.addLayout(grid)

        bot = QtWidgets.QHBoxLayout()
        bot.setSpacing(6)
        b_fold = QtWidgets.QPushButton("🔽 本轮收起至窗口右下角小角标")
        b_fold.setStyleSheet(btn_style)
        b_fold.setCursor(QtCore.Qt.CursorShape.PointingHandCursor)
        b_fold.clicked.connect(lambda: (self.hide(), self.collapse_in_window.emit()))
        bot.addWidget(b_fold, 1)
        root.addLayout(bot)

    def update_data(self, status: Optional[dict[str, Any]], prefs: dict[str, Any]) -> None:
        if not status:
            self._badge_lbl.setText("离线")
            return

        if status.get("waitingAlerts"):
            self._badge_lbl.setText(self.dialogue.first("statusWaiting"))
        elif status.get("isThinking"):
            self._badge_lbl.setText(self.dialogue.first("statusWorking"))
        else:
            c0 = status.get("activeConv") or {}
            if float(c0.get("contextPct") or 0) >= 80.0:
                self._badge_lbl.setText(self.dialogue.first("statusTired"))
            else:
                self._badge_lbl.setText(self.dialogue.first("statusIdle"))

        c = status.get("activeConv")
        q = status.get("quota") or {}
        t = status.get("today") or {}

        if c:
            self._conv_lbl.setText(f"{c.get('projectName', 'Claude')} · {c.get('title', '')[:42]}")
            pct = float(c.get("contextPct") or 0)
            self._bars["ctx"][0].setText(
                f"{pct:.1f}% ({fmt_tokens(c.get('contextTokens'))}/{fmt_tokens(c.get('maxContextTokens'))})"
            )
            self._bars["ctx"][1].setValue(int(min(100, round(pct))))
            tps = f" · {c['tokPerSec']} tok/s" if c.get("tokPerSec") else ""
            cost = f" · 参考 ${c['totalCostUSD']:.2f}" if (c.get("totalCostUSD") or 0) > 0 else ""
            self._meta_lbl.setText(
                f"模型：{c.get('modelLabel', 'Claude')}  |  缓存命中：{c.get('cacheHitPct', 0)}%{tps}{cost}\n"
                f"今日累计：{fmt_tokens(t.get('totalTokens'))} tokens（{t.get('rounds', 0)} 轮 · 缓存 {t.get('cacheHitPct', 0)}%）"
            )
        else:
            self._conv_lbl.setText("暂无最近活跃会话")
            self._bars["ctx"][0].setText("--")
            self._bars["ctx"][1].setValue(0)
            self._meta_lbl.setText(f"今日累计：{fmt_tokens(t.get('totalTokens'))} tokens")

        fh = q.get("fiveHourRemainingPct")
        if fh is not None:
            cd = fmt_countdown(q.get("fiveHourResetEstMs"))
            self._bars["fh"][0].setText(f"剩 {fh}%{f' ({cd})' if cd else ''}")
            self._bars["fh"][1].setValue(int(fh))
        else:
            self._bars["fh"][0].setText("待采样")
            self._bars["fh"][1].setValue(0)

        wk = q.get("weeklyRemainingPct")
        if wk is not None:
            cd = fmt_countdown(q.get("weeklyResetEstMs"))
            self._bars["wk"][0].setText(f"剩 {wk}%{f' ({cd})' if cd else ''}")
            self._bars["wk"][1].setValue(int(wk))
        else:
            self._bars["wk"][0].setText("待采样")
            self._bars["wk"][1].setValue(0)

    def paintEvent(self, _event: QtGui.QPaintEvent) -> None:
        p = QtGui.QPainter(self)
        p.setRenderHint(QtGui.QPainter.RenderHint.Antialiasing, True)
        rect = QtCore.QRectF(1.5, 1.5, self.width() - 3.0, self.height() - 3.0)
        if self._dark:
            p.setPen(QtGui.QPen(QtGui.QColor(217, 119, 87, 115), 1.3))
            p.setBrush(QtGui.QColor(38, 38, 36, 248))
        else:
            p.setPen(QtGui.QPen(QtGui.QColor(217, 119, 87, 145), 1.4))
            p.setBrush(QtGui.QColor(255, 251, 247, 248))
        p.drawRoundedRect(rect, 15.0, 15.0)


class SettingsDialog(QtWidgets.QDialog):
    """Claude-native adaptive dark/light settings dialog (single chibi version, no skin selector)."""

    prefs_changed = QtCore.Signal(dict)
    test_sound_requested = QtCore.Signal(str)

    def __init__(self, prefs: dict[str, Any], dark: bool, parent: Optional[QtWidgets.QWidget] = None, *, shared=False) -> None:
        super().__init__(parent)
        self.setWindowTitle("克劳德大小姐挂件设置")
        self.setFixedWidth(456)
        self.setWindowIcon(QtGui.QIcon(str(ASSETS_DIR / "logo.png")))
        pal = theme_palette(dark)

        self.setStyleSheet(
            f"QDialog {{ background:{pal['bg']}; color:{pal['text']}; font-family:'Segoe UI','Microsoft YaHei'; }}"
            f"QLabel {{ color:{pal['text']}; font-size:12.5px; font-weight:600; }}"
            f"QCheckBox {{ color:{pal['text']}; font-size:12.5px; spacing:6px; }}"
            f"QCheckBox::indicator {{ width:16px; height:16px; border-radius:4px; border:1.5px solid #B58268; background:{pal['card']}; }}"
            "QCheckBox::indicator:checked { background:#D97757; border-color:#D97757; }"
            f"QComboBox, QSpinBox, QTextEdit {{ background:{pal['card']}; color:{pal['text']}; border:1px solid {pal['border']}; border-radius:8px; padding:5px 8px; font-size:12.5px; selection-background-color:#D97757; selection-color:#FFFFFF; }}"
            f"QComboBox QAbstractItemView {{ background:{pal['card']}; color:{pal['text']}; selection-background-color:{pal['soft']}; selection-color:{pal['text']}; border:1px solid {pal['border']}; }}"
            "QComboBox::drop-down { border:none; width:22px; }"
            f"QPushButton {{ background:{pal['soft']}; color:{pal['text']}; border:1px solid {pal['border']}; border-radius:8px; padding:6px 12px; font-weight:600; font-size:12.5px; }}"
            f"QPushButton:hover {{ background:{pal['hover']}; }}"
            "QPushButton#saveBtn { background:#D97757; color:#FFFFFF; border:none; }"
            "QPushButton#saveBtn:hover { background:#E58767; }"
        )

        form = QtWidgets.QFormLayout(self)
        form.setSpacing(10)
        form.setContentsMargins(18, 16, 18, 16)

        size_row = QtWidgets.QHBoxLayout()
        self.sld_size = QtWidgets.QSlider(QtCore.Qt.Orientation.Horizontal)
        self.sld_size.setRange(72, 220)
        self.sld_size.setValue(int(prefs.get("size", DEFAULT_PET_SIZE)))
        self.lbl_size = QtWidgets.QLabel(f"{self.sld_size.value()} px")
        self.sld_size.valueChanged.connect(lambda v: self.lbl_size.setText(f"{v} px"))
        size_row.addWidget(self.sld_size)
        size_row.addWidget(self.lbl_size)
        form.addRow("立绘大小：", size_row)

        snd_row = QtWidgets.QHBoxLayout()
        self.chk_sound = QtWidgets.QCheckBox("启用音效")
        self.chk_sound.setChecked(bool(prefs.get("soundEnabled", True)))
        self.cmb_sound = QtWidgets.QComboBox()
        for lbl, val in (("Q弹嘟音", "boing"), ("傲娇喵声", "nya"), ("软萌啾声", "duck"), ("星芒风铃", "combo_chime")):
            self.cmb_sound.addItem(lbl, val)
        sidx = self.cmb_sound.findData(prefs.get("pokeSound", "boing"))
        if sidx >= 0:
            self.cmb_sound.setCurrentIndex(sidx)
        btn_test = QtWidgets.QPushButton("试听")
        btn_test.clicked.connect(lambda: self.test_sound_requested.emit(str(self.cmb_sound.currentData())))
        snd_row.addWidget(self.chk_sound)
        if shared:
            self.cmb_sound.hide()
            btn_test.deleteLater()
            snd_row.addWidget(QtWidgets.QLabel("音色和音量跟随 Gemini"))
        else:
            snd_row.addWidget(self.cmb_sound, 1)
            snd_row.addWidget(btn_test)
        form.addRow("摸头音效：", snd_row)

        self.chk_review = QtWidgets.QCheckBox("待审批/提问时自动弹窗提醒 + 铃音")
        self.chk_review.setChecked(bool(prefs.get("reviewAlertEnabled", True)))
        form.addRow("", self.chk_review)

        self.chk_turn_end = QtWidgets.QCheckBox("每轮对话结束冒泡 10 秒播报本轮消耗")
        self.chk_turn_end.setChecked(bool(prefs.get("turnEndBubbleEnabled", True)))
        form.addRow("", self.chk_turn_end)

        self.chk_rage = None
        if not shared:
            self.chk_rage = QtWidgets.QCheckBox("暴躁模式（工作时用粗口催你离开）")
            self._rage_at_open = rage_mode_file().is_file()
            self.chk_rage.setChecked(self._rage_at_open)
            form.addRow("", self.chk_rage)

        self.spn_hide = QtWidgets.QSpinBox()
        self.spn_hide.setRange(0, 30)
        self.spn_hide.setSuffix(" 秒（0=不自动收起）")
        self.spn_hide.setValue(int(prefs.get("bubbleAutoHideSec", DEFAULT_BUBBLE_SECONDS)))
        form.addRow("气泡收起：", self.spn_hide)

        self.txt_quotes = QtWidgets.QTextEdit()
        self.txt_quotes.setFixedHeight(104)
        self.txt_quotes.setPlainText("\n".join(prefs.get("customQuotes") or []))
        form.addRow("台词语录\n(每行一条)：", self.txt_quotes)

        btns = QtWidgets.QHBoxLayout()
        btns.addStretch(1)
        b_cancel = QtWidgets.QPushButton("取消")
        b_save = QtWidgets.QPushButton("保存并生效")
        b_save.setObjectName("saveBtn")
        b_cancel.clicked.connect(self.reject)
        b_save.clicked.connect(self._on_save)
        btns.addWidget(b_cancel)
        btns.addWidget(b_save)
        form.addRow("", btns)

    def _on_save(self) -> None:
        if self.chk_rage is not None and self.chk_rage.isChecked() != self._rage_at_open:
            marker = rage_mode_file()
            try:
                if self.chk_rage.isChecked():
                    marker.parent.mkdir(parents=True, exist_ok=True)
                    marker.touch(exist_ok=True)
                else:
                    marker.unlink(missing_ok=True)
            except OSError as err:
                QtWidgets.QMessageBox.warning(self, "无法保存暴躁模式", str(err))
                return
        quotes = [ln.strip() for ln in self.txt_quotes.toPlainText().splitlines() if ln.strip()]
        patch = {
            "size": int(self.sld_size.value()),
            "soundEnabled": self.chk_sound.isChecked(),
            "pokeSound": str(self.cmb_sound.currentData()),
            "reviewAlertEnabled": self.chk_review.isChecked(),
            "turnEndBubbleEnabled": self.chk_turn_end.isChecked(),
            "bubbleAutoHideSec": int(self.spn_hide.value()),
            "customQuotes": quotes,
        }
        self.prefs_changed.emit(patch)
        self.accept()


class HeatmapGridWidget(QtWidgets.QWidget):
    """Native crisp 18-week Claude-themed daily token heatmap."""

    day_hovered = QtCore.Signal(str)

    def __init__(self, dark: bool, parent: Optional[QtWidgets.QWidget] = None) -> None:
        super().__init__(parent)
        self._dark = dark
        self._days: list[dict[str, Any]] = []
        self._cell = 19
        self._gap = 5
        self.setMouseTracking(True)
        self.setMinimumHeight(7 * (self._cell + self._gap) + 14)

    def set_days(self, days: list[dict[str, Any]]) -> None:
        self._days = days or []
        cols = max(1, (len(self._days) + 6) // 7)
        self.setMinimumWidth(cols * (self._cell + self._gap) + 14)
        self.update()

    def _cell_index_at(self, pos: QtCore.QPoint) -> int:
        step = self._cell + self._gap
        col = (pos.x() - 6) // step
        row = (pos.y() - 6) // step
        if col < 0 or row < 0 or row >= 7:
            return -1
        idx = col * 7 + row
        return idx if 0 <= idx < len(self._days) else -1

    def mouseMoveEvent(self, event: QtGui.QMouseEvent) -> None:
        idx = self._cell_index_at(event.position().toPoint())
        if idx >= 0:
            d = self._days[idx]
            top = f" · 主力 {d['topModel']}" if d.get("topModel") else ""
            tip = (
                f"{d.get('date')} ({d.get('weekday')})：{fmt_tokens(d.get('totalTokens'))} tokens · "
                f"缓存命中 {d.get('cacheHitPct', 0)}% · {d.get('rounds', 0)} 轮{top}"
            )
            self.day_hovered.emit(tip)
            QtWidgets.QToolTip.showText(event.globalPosition().toPoint(), tip, self)

    def paintEvent(self, _event: QtGui.QPaintEvent) -> None:
        p = QtGui.QPainter(self)
        p.setRenderHint(QtGui.QPainter.RenderHint.Antialiasing, True)
        pal = theme_palette(self._dark)
        p.fillRect(self.rect(), QtGui.QColor(pal["card"]))
        if not self._days:
            return
        max_tok = max([1] + [int(d.get("totalTokens") or 0) for d in self._days])
        levels = [QtGui.QColor(pal[f"hm{i}"]) for i in range(5)]
        step = self._cell + self._gap
        for idx, d in enumerate(self._days):
            col = idx // 7
            row = idx % 7
            tok = int(d.get("totalTokens") or 0)
            if tok <= 0:
                lv = 0
            else:
                r = tok / max_tok
                lv = 4 if r > 0.72 else 3 if r > 0.42 else 2 if r > 0.16 else 1
            rect = QtCore.QRectF(6 + col * step, 6 + row * step, self._cell, self._cell)
            p.setPen(QtCore.Qt.PenStyle.NoPen)
            p.setBrush(levels[lv])
            p.drawRoundedRect(rect, 3.5, 3.5)
            if d.get("isToday"):
                p.setPen(QtGui.QPen(QtGui.QColor(pal["hm_today"]), 1.6))
                p.setBrush(QtCore.Qt.BrushStyle.NoBrush)
                p.drawRoundedRect(rect.adjusted(0.8, 0.8, -0.8, -0.8), 3.5, 3.5)


_DASHBOARDS: "weakref.WeakSet[DashboardWindow]" = weakref.WeakSet()


@atexit.register
def _stop_dashboard_workers() -> None:
    # A request thread still parked in the queue while Qt tears down crashes the interpreter on exit.
    for board in list(_DASHBOARDS):
        board.stop_worker()


class DashboardWindow(QtWidgets.QMainWindow):
    """Claude-native adaptive dark/light PySide6 Observer Dashboard."""

    fetched = QtCore.Signal(object, object)

    def __init__(self, bridge: LocalServerBridge, dark: bool, dialogue: Dialogue) -> None:
        super().__init__()
        self.bridge = bridge
        self.dialogue = dialogue
        self._dark = dark
        self._selected_conv_id: str = ""
        self._daily_days: list[dict[str, Any]] = []
        self._daily_range: int = 14
        # Requests run in order on one worker thread so a slow server never freezes the window.
        self._jobs: queue.Queue[tuple[str, float, Any]] = queue.Queue()
        self._worker: Optional[threading.Thread] = None
        self._pending = 0
        self.fetched.connect(self._on_fetched)
        _DASHBOARDS.add(self)
        pal = theme_palette(dark)

        self.setWindowTitle("克劳德大小姐观察台 · Claude Observer")
        self.setWindowIcon(QtGui.QIcon(str(ASSETS_DIR / "logo.png")))
        self.resize(980, 700)
        self.setStyleSheet(
            f"QMainWindow, QWidget#root {{ background:{pal['bg']}; color:{pal['text']}; font-family:'Segoe UI','Microsoft YaHei'; }}"
            f"QFrame.card {{ background:{pal['card']}; border:1px solid {pal['border_subtle']}; border-radius:14px; }}"
            f"QLabel {{ color:{pal['text']}; }}"
            f"QLabel.muted {{ color:{pal['muted']}; font-size:12px; }}"
            f"QLabel.kpi {{ color:{pal['text']}; font-size:24px; font-weight:800; }}"
            "QTabWidget::pane { border:none; background:transparent; }"
            f"QTabBar::tab {{ background:{pal['soft']}; color:{pal['muted']}; border:1px solid {pal['border_subtle']}; border-radius:10px; padding:7px 16px; margin-right:6px; font-weight:700; font-size:12.5px; }}"
            "QTabBar::tab:selected { background:#D97757; color:#FFFFFF; border-color:#D97757; }"
            f"QPushButton {{ background:{pal['soft']}; color:{pal['text']}; border:1px solid {pal['border_subtle']}; border-radius:9px; padding:6px 13px; font-weight:600; font-size:12px; }}"
            f"QPushButton:hover {{ background:{pal['hover']}; border-color:#D97757; }}"
            "QPushButton.primary { background:#D97757; color:#FFFFFF; border:none; }"
            "QPushButton.primary:hover { background:#E58767; }"
            f"QListWidget {{ background:{pal['card']}; color:{pal['text']}; border:1px solid {pal['border_subtle']}; border-radius:12px; padding:4px; outline:none; }}"
            f"QListWidget::item {{ padding:8px 10px; border-radius:8px; color:{pal['text']}; }}"
            f"QListWidget::item:selected {{ background:{pal['badge_bg']}; color:{pal['badge_fg']}; font-weight:700; }}"
            f"QTableWidget {{ background:{pal['card']}; color:{pal['text']}; gridline-color:{pal['soft']}; border:1px solid {pal['border_subtle']}; border-radius:12px; }}"
            f"QHeaderView::section {{ background:{pal['soft']}; color:{pal['muted']}; font-weight:700; border:none; padding:7px 8px; }}"
            f"QPlainTextEdit {{ background:{pal['card']}; color:{pal['text']}; border:1px solid {pal['border_subtle']}; border-radius:12px; padding:10px; font-family:Consolas,'Microsoft YaHei'; font-size:12.5px; }}"
            f"QProgressBar {{ background:{pal['track']}; border-radius:4px; border:none; }}"
            "QProgressBar::chunk { background:qlineargradient(x1:0,y1:0,x2:1,y2:0, stop:0 #D97757, stop:1 #E8A252); border-radius:4px; }"
        )

        root = QtWidgets.QWidget()
        root.setObjectName("root")
        self.setCentralWidget(root)
        main_ly = QtWidgets.QVBoxLayout(root)
        main_ly.setContentsMargins(18, 16, 18, 16)
        main_ly.setSpacing(12)

        hdr = QtWidgets.QFrame()
        hdr.setProperty("class", "card")
        hly = QtWidgets.QHBoxLayout(hdr)
        hly.setContentsMargins(16, 10, 16, 10)
        logo_lbl = QtWidgets.QLabel()
        logo_pm = QtGui.QPixmap(str(ASSETS_DIR / "logo.png"))
        if not logo_pm.isNull():
            logo_lbl.setPixmap(
                logo_pm.scaled(
                    46, 46, QtCore.Qt.AspectRatioMode.KeepAspectRatio, QtCore.Qt.TransformationMode.SmoothTransformation
                )
            )
        title_box = QtWidgets.QVBoxLayout()
        t1 = QtWidgets.QLabel("克劳德大小姐观察台 · Claude Observer")
        t1.setStyleSheet(f"font-size:16px; font-weight:800; color:{pal['text']};")
        self.lbl_sub = QtWidgets.QLabel("正在读取本机 Claude Desktop / Claude Code 遥测…")
        self.lbl_sub.setProperty("class", "muted")
        title_box.addWidget(t1)
        title_box.addWidget(self.lbl_sub)
        btn_ref = QtWidgets.QPushButton("🔄 刷新")
        btn_web = QtWidgets.QPushButton("🌐 浏览器打开 Web 版")
        btn_ref.clicked.connect(lambda: self.refresh_all(force=True))
        btn_web.clicked.connect(lambda: QtGui.QDesktopServices.openUrl(QtCore.QUrl(self.bridge.dashboard_url("overview"))))
        hly.addWidget(logo_lbl)
        hly.addLayout(title_box, 1)
        hly.addWidget(btn_ref)
        hly.addWidget(btn_web)
        main_ly.addWidget(hdr)

        self.tabs = QtWidgets.QTabWidget()
        main_ly.addWidget(self.tabs, 1)

        # TAB 0: Overview
        tab_ov = QtWidgets.QWidget()
        ov_ly = QtWidgets.QVBoxLayout(tab_ov)
        ov_ly.setContentsMargins(0, 8, 0, 0)
        ov_ly.setSpacing(12)

        kpi_row = QtWidgets.QHBoxLayout()
        kpi_row.setSpacing(10)
        self._kpis: dict[str, tuple[QtWidgets.QLabel, QtWidgets.QLabel, QtWidgets.QProgressBar]] = {}
        for k, title in (
            ("fh", "5 小时剩余额度"),
            ("wk", "7 天剩余额度"),
            ("ctx", "活跃会话上下文"),
            ("today", "今日累计消耗"),
        ):
            c = QtWidgets.QFrame()
            c.setProperty("class", "card")
            cl = QtWidgets.QVBoxLayout(c)
            cl.setContentsMargins(14, 12, 14, 12)
            cl.setSpacing(4)
            lt = QtWidgets.QLabel(title)
            lt.setProperty("class", "muted")
            lv = QtWidgets.QLabel("--")
            lv.setProperty("class", "kpi")
            ls = QtWidgets.QLabel("--")
            ls.setProperty("class", "muted")
            ls.setWordWrap(True)
            pb = QtWidgets.QProgressBar()
            pb.setFixedHeight(7)
            pb.setTextVisible(False)
            pb.setRange(0, 100)
            cl.addWidget(lt)
            cl.addWidget(lv)
            cl.addWidget(pb)
            cl.addWidget(ls)
            kpi_row.addWidget(c, 1)
            self._kpis[k] = (lv, ls, pb)
        ov_ly.addLayout(kpi_row)

        split = QtWidgets.QHBoxLayout()
        split.setSpacing(12)
        left_box = QtWidgets.QVBoxLayout()
        lbl_cl = QtWidgets.QLabel("最近 Claude 会话（点击切换上下文拆解与交接）")
        lbl_cl.setStyleSheet(f"font-weight:700; font-size:13px; color:{pal['text']};")
        self.conv_list = QtWidgets.QListWidget()
        self.conv_list.currentRowChanged.connect(self._on_conv_selected)
        left_box.addWidget(lbl_cl)
        left_box.addWidget(self.conv_list, 1)

        bd_card = QtWidgets.QFrame()
        bd_card.setProperty("class", "card")
        bd_ly = QtWidgets.QVBoxLayout(bd_card)
        bd_ly.setContentsMargins(14, 12, 14, 12)
        bd_ly.setSpacing(8)
        self.lbl_bd_title = QtWidgets.QLabel("上下文构成深度拆解")
        self.lbl_bd_title.setStyleSheet(f"font-weight:800; font-size:13.5px; color:{pal['text']};")
        bd_ly.addWidget(self.lbl_bd_title)
        self._bd_rows: list[tuple[QtWidgets.QLabel, QtWidgets.QProgressBar, QtWidgets.QLabel]] = []
        for _ in range(5):
            rly = QtWidgets.QHBoxLayout()
            la = QtWidgets.QLabel("--")
            la.setFixedWidth(92)
            la.setProperty("class", "muted")
            pb = QtWidgets.QProgressBar()
            pb.setFixedHeight(9)
            pb.setTextVisible(False)
            pb.setRange(0, 100)
            lb = QtWidgets.QLabel("--")
            lb.setFixedWidth(108)
            lb.setAlignment(QtCore.Qt.AlignmentFlag.AlignRight | QtCore.Qt.AlignmentFlag.AlignVCenter)
            lb.setStyleSheet("font-weight:700; font-size:12px;")
            rly.addWidget(la)
            rly.addWidget(pb, 1)
            rly.addWidget(lb)
            bd_ly.addLayout(rly)
            self._bd_rows.append((la, pb, lb))
        self.lbl_bd_tools = QtWidgets.QLabel("")
        self.lbl_bd_tools.setWordWrap(True)
        self.lbl_bd_tools.setProperty("class", "muted")
        bd_ly.addWidget(self.lbl_bd_tools)
        bd_ly.addStretch(1)

        split.addLayout(left_box, 5)
        split.addWidget(bd_card, 5)
        ov_ly.addLayout(split, 1)
        self.tabs.addTab(tab_ov, "📊 实时总览与拆解")

        # TAB 1: 18-Week Heatmap
        tab_hm = QtWidgets.QWidget()
        hm_ly = QtWidgets.QVBoxLayout(tab_hm)
        hm_ly.setContentsMargins(0, 8, 0, 0)
        hm_ly.setSpacing(12)

        hm_card = QtWidgets.QFrame()
        hm_card.setProperty("class", "card")
        hcl = QtWidgets.QVBoxLayout(hm_card)
        hcl.setContentsMargins(16, 12, 16, 12)
        hcl.setSpacing(6)
        hh = QtWidgets.QHBoxLayout()
        ht = QtWidgets.QLabel("18 周每日 Token 活跃热力图")
        ht.setStyleSheet("font-weight:800; font-size:13.5px;")
        self.lbl_hm_sum = QtWidgets.QLabel("--")
        self.lbl_hm_sum.setProperty("class", "muted")
        hh.addWidget(ht)
        hh.addStretch(1)
        hh.addWidget(self.lbl_hm_sum)
        hcl.addLayout(hh)

        self.hm_widget = HeatmapGridWidget(dark)
        self.lbl_hm_tip = QtWidgets.QLabel("鼠标悬停任意色块查看当日明细")
        self.lbl_hm_tip.setProperty("class", "muted")
        self.hm_widget.day_hovered.connect(self.lbl_hm_tip.setText)
        scroll = QtWidgets.QScrollArea()
        scroll.setWidget(self.hm_widget)
        scroll.setWidgetResizable(False)
        scroll.setFrameShape(QtWidgets.QFrame.Shape.NoFrame)
        scroll.setStyleSheet(f"QScrollArea {{ background:{pal['card']}; border:none; }}")
        scroll.viewport().setStyleSheet(f"background:{pal['card']};")
        scroll.setFixedHeight(192)
        hcl.addWidget(scroll)
        hcl.addWidget(self.lbl_hm_tip)
        hm_ly.addWidget(hm_card)

        range_row = QtWidgets.QHBoxLayout()
        rl = QtWidgets.QLabel("每日 Token 明细")
        rl.setStyleSheet("font-weight:800; font-size:13.5px;")
        range_row.addWidget(rl)
        range_row.addStretch(1)
        for d_n in (7, 14, 30):
            b = QtWidgets.QPushButton(f"近 {d_n} 天")
            b.clicked.connect(lambda _=False, n=d_n: self._set_daily_range(n))
            range_row.addWidget(b)
        hm_ly.addLayout(range_row)

        self.tbl_daily = QtWidgets.QTableWidget(0, 6)
        self.tbl_daily.setHorizontalHeaderLabels(["日期", "星期", "总 Token", "缓存命中", "轮次 / 步数", "主力模型"])
        self.tbl_daily.horizontalHeader().setStretchLastSection(True)
        self.tbl_daily.verticalHeader().setVisible(False)
        self.tbl_daily.setEditTriggers(QtWidgets.QAbstractItemView.EditTrigger.NoEditTriggers)
        hm_ly.addWidget(self.tbl_daily, 1)
        self.tabs.addTab(tab_hm, "🗓️ 18 周热力图与每日明细")

        # TAB 2: Smart Handoff
        tab_ho = QtWidgets.QWidget()
        ho_ly = QtWidgets.QVBoxLayout(tab_ho)
        ho_ly.setContentsMargins(0, 8, 0, 0)
        ho_ly.setSpacing(10)
        ho_top = QtWidgets.QHBoxLayout()
        self.lbl_ho_title = QtWidgets.QLabel("Smart Handoff 交接提示词")
        self.lbl_ho_title.setStyleSheet("font-weight:800; font-size:14px;")
        btn_ho_gen = QtWidgets.QPushButton("重新整理")
        btn_ho_copy = QtWidgets.QPushButton("📋 一键复制 Markdown")
        btn_ho_copy.setProperty("class", "primary")
        btn_ho_gen.clicked.connect(self._load_handoff)
        btn_ho_copy.clicked.connect(self._copy_handoff_text)
        ho_top.addWidget(self.lbl_ho_title)
        ho_top.addStretch(1)
        ho_top.addWidget(btn_ho_gen)
        ho_top.addWidget(btn_ho_copy)
        self.txt_handoff = QtWidgets.QPlainTextEdit()
        self.txt_handoff.setReadOnly(True)
        ho_ly.addLayout(ho_top)
        ho_ly.addWidget(self.txt_handoff, 1)
        self.tabs.addTab(tab_ho, "📋 交接提示词")

    def open_tab(self, tab_name: str = "overview") -> None:
        idx = {"overview": 0, "heatmap": 1, "handoff": 2}.get(tab_name, 0)
        self.tabs.setCurrentIndex(idx)
        self.refresh_all(force=False)
        self.show()
        self.raise_()
        self.activateWindow()

    def _fetch(self, path: str, done: Any, timeout: float = 2.5) -> None:
        self._pending += 1
        self._jobs.put((path, timeout, done))
        if self._worker is None:
            self._worker = threading.Thread(target=self._fetch_loop, daemon=True)
            self._worker.start()

    def stop_worker(self, timeout: float = 4.0) -> None:
        worker, self._worker = self._worker, None
        if worker is not None:
            self._jobs.put(None)
            worker.join(timeout)

    def _fetch_loop(self) -> None:
        while True:
            job = self._jobs.get()
            if job is None:
                return
            path, timeout, done = job
            data = self.bridge.get_json(path, timeout=timeout)
            try:
                self.fetched.emit(done, data)
            except RuntimeError:  # window already destroyed during shutdown
                return

    def _on_fetched(self, done: Any, data: Any) -> None:
        self._pending -= 1
        done(data)

    def wait_idle(self, timeout: float = 6.0) -> None:
        """Process events until queued requests have rendered (self-test captures)."""
        deadline = time.monotonic() + timeout
        while self._pending and time.monotonic() < deadline:
            QtWidgets.QApplication.processEvents()
            time.sleep(0.01)

    def refresh_all(self, force: bool = False) -> None:
        flag = "1" if force else "0"
        self._fetch(f"/api/status?refresh={flag}", self._on_status, timeout=3.0)
        self._fetch(f"/api/daily-tokens?days=126&refresh={flag}", self._on_daily, timeout=3.0)

    def _on_status(self, st: Any) -> None:
        if st and st.get("ok"):
            self._render_status(st)
        self._load_handoff()

    def _on_daily(self, dl: Any) -> None:
        if dl and dl.get("ok"):
            self._daily_days = dl.get("days") or []
            self.hm_widget.set_days(self._daily_days)
            at = dl.get("allTime") or {}
            self.lbl_hm_sum.setText(
                f"连续活跃 {dl.get('streakDays', 0)} 天 · 历史累计 {fmt_tokens(at.get('totalTokens'))}（缓存 {at.get('cacheHitPct', 0)}%）"
            )
            self._render_daily_table()

    def _render_status(self, st: dict[str, Any]) -> None:
        self.lbl_sub.setText(
            f"已监控 {st.get('totalConversations', 0)} 个会话 · "
            + self.dialogue.first("dashboardWorking" if st.get("isThinking") else "dashboardIdle")
        )
        q = st.get("quota") or {}
        c = st.get("activeConv")
        t = st.get("today") or {}

        fh = q.get("fiveHourRemainingPct")
        fh_used = q.get("fiveHourUsedPct")
        self._kpis["fh"][0].setText(f"{fh}%" if fh is not None else "--")
        self._kpis["fh"][2].setValue(int(fh) if fh is not None else 0)
        self._kpis["fh"][1].setText(
            fmt_countdown(q.get("fiveHourResetEstMs"))
            or (f"已用 {fh_used}%" if fh_used is not None else "等待下次采样")
        )

        wk = q.get("weeklyRemainingPct")
        wk_used = q.get("weeklyUsedPct")
        self._kpis["wk"][0].setText(f"{wk}%" if wk is not None else "--")
        self._kpis["wk"][2].setValue(int(wk) if wk is not None else 0)
        self._kpis["wk"][1].setText(
            fmt_countdown(q.get("weeklyResetEstMs"))
            or (f"已用 {wk_used}%" if wk_used is not None else "等待下次采样")
        )

        if c:
            pct = float(c.get("contextPct") or 0)
            self._kpis["ctx"][0].setText(f"{pct:.1f}%")
            self._kpis["ctx"][2].setValue(int(min(100, round(pct))))
            self._kpis["ctx"][1].setText(
                f"{c.get('modelShort', 'Claude')} · {fmt_tokens(c.get('contextTokens'))}/{fmt_tokens(c.get('maxContextTokens'))}"
            )
        else:
            self._kpis["ctx"][0].setText("--")
            self._kpis["ctx"][2].setValue(0)
            self._kpis["ctx"][1].setText("暂无活跃会话")

        self._kpis["today"][0].setText(fmt_tokens(t.get("totalTokens")))
        self._kpis["today"][2].setValue(int(min(100, round(float(t.get("cacheHitPct") or 0)))))
        self._kpis["today"][1].setText(
            f"缓存命中 {t.get('cacheHitPct', 0)}% · {t.get('rounds', 0)} 轮 · {t.get('topModel') or 'Claude'}"
        )

        convs = st.get("conversations") or []
        self.conv_list.blockSignals(True)
        self.conv_list.clear()
        sel_row = 0
        if not self._selected_conv_id and c:
            self._selected_conv_id = str(c.get("id") or "")
        for i, item in enumerate(convs[:25]):
            cid = str(item.get("id") or "")
            if cid == self._selected_conv_id:
                sel_row = i
            tag = " [待审批]" if item.get("waitState") else (" [推演中]" if item.get("isThinking") else "")
            line = (
                f"{item.get('projectName', 'Claude')} · {item.get('title', '')[:34]}{tag}\n"
                f"   上下文 {item.get('contextPct', 0)}% · 缓存 {item.get('cacheHitPct', 0)}% · "
                f"{item.get('modelShort', '')} · 累计 {fmt_tokens(item.get('totalTokens'))}"
            )
            lw = QtWidgets.QListWidgetItem(line)
            lw.setData(QtCore.Qt.ItemDataRole.UserRole, cid)
            self.conv_list.addItem(lw)
        if convs:
            self.conv_list.setCurrentRow(sel_row)
        self.conv_list.blockSignals(False)
        if self._selected_conv_id:
            self._load_breakdown(self._selected_conv_id)

    def _on_conv_selected(self, row: int) -> None:
        item = self.conv_list.item(row)
        if not item:
            return
        cid = str(item.data(QtCore.Qt.ItemDataRole.UserRole) or "")
        if cid:
            self._selected_conv_id = cid
            self._load_breakdown(cid)
            self._load_handoff()

    def _load_breakdown(self, conv_id: str) -> None:
        self._fetch(f"/api/context-breakdown?convId={urllib.parse.quote(conv_id)}", self._render_breakdown)

    def _render_breakdown(self, bd: Any) -> None:
        if not bd or not bd.get("ok"):
            return
        c = bd.get("conversation") or {}
        self.lbl_bd_title.setText(f"上下文拆解：{c.get('projectName', '')} · {c.get('modelLabel', '')}")
        cats = bd.get("categories") or []
        for idx, (la, pb, lb) in enumerate(self._bd_rows):
            if idx < len(cats):
                cat = cats[idx]
                la.setText(str(cat.get("label", "")))
                pb.setValue(int(min(100, max(1, round(float(cat.get("pct") or 0))))))
                lb.setText(f"{cat.get('pct', 0)}% ({fmt_tokens(cat.get('estTokens'))})")
        tools = bd.get("topTools") or []
        if tools:
            self.lbl_bd_tools.setText("高频工具：" + " · ".join(f"{t['name']}×{t['count']}" for t in tools[:8]))
        else:
            self.lbl_bd_tools.setText("暂无工具调用记录")

    def _set_daily_range(self, days: int) -> None:
        self._daily_range = days
        self._render_daily_table()

    def _render_daily_table(self) -> None:
        rows = list(reversed(self._daily_days[-self._daily_range :]))
        self.tbl_daily.setRowCount(len(rows))
        for r, d in enumerate(rows):
            date_txt = f"{d.get('date', '')}{' (今天)' if d.get('isToday') else ''}"
            vals = [
                date_txt,
                str(d.get("weekday", "")),
                fmt_tokens(d.get("totalTokens")),
                f"{d.get('cacheHitPct', 0)}%",
                f"{d.get('rounds', 0)} / {d.get('steps', 0)}",
                str(d.get("topModel") or "-"),
            ]
            for c, txt in enumerate(vals):
                it = QtWidgets.QTableWidgetItem(txt)
                if c in (2, 3, 4):
                    it.setTextAlignment(QtCore.Qt.AlignmentFlag.AlignRight | QtCore.Qt.AlignmentFlag.AlignVCenter)
                self.tbl_daily.setItem(r, c, it)
        self.tbl_daily.resizeColumnsToContents()

    def _load_handoff(self) -> None:
        self._fetch(f"/api/handoff-summary?convId={urllib.parse.quote(self._selected_conv_id)}", self._render_handoff)

    def _render_handoff(self, res: Any) -> None:
        if res and res.get("ok"):
            self.lbl_ho_title.setText(f"Smart Handoff · {res.get('projectName', 'Claude')}")
            self.txt_handoff.setPlainText(str(res.get("markdown") or ""))
        else:
            self.txt_handoff.setPlainText("暂无可整理的活跃会话")

    def _copy_handoff_text(self) -> None:
        QtWidgets.QApplication.clipboard().setText(self.txt_handoff.toPlainText())
        self.lbl_ho_title.setText("已复制到剪贴板 ✓")


class PortraitFrames(dict):
    """Decode only poses that are actually painted, without populating Qt's global pixmap cache."""

    def __missing__(self, pose):
        if pose not in FRAMES:
            raise KeyError(pose)
        fp = FRAMES_DIR / f"{pose}.png"
        image = QtGui.QImage(str(fp))
        if image.isNull() and pose != "idle":
            return self["idle"]
        pixmap = QtGui.QPixmap.fromImage(image)
        if len(self) >= 4:
            del self[next(iter(self))]
        self[pose] = pixmap
        return pixmap


class ClaudeMascotWidget(QtWidgets.QWidget):
    """Frameless 0px bottom-right-tucked chibi Claude-chan fused natively to Claude Desktop."""

    status_fetched = QtCore.Signal(object)
    handoff_fetched = QtCore.Signal(str, object)
    win_event_ping = QtCore.Signal()

    def __init__(self, bridge: LocalServerBridge) -> None:
        # Note: NO WindowStaysOnTopHint by default -> bonded directly to Claude Desktop's exact Z-order!
        super().__init__(
            None,
            QtCore.Qt.WindowType.FramelessWindowHint
            | QtCore.Qt.WindowType.Tool
            | QtCore.Qt.WindowType.WindowDoesNotAcceptFocus,
        )
        self.setAttribute(QtCore.Qt.WidgetAttribute.WA_TranslucentBackground, True)
        self.setAttribute(QtCore.Qt.WidgetAttribute.WA_ShowWithoutActivating, True)
        self.setMouseTracking(True)

        self.bridge = bridge
        self.tracker = Win32ClaudeTracker()
        self._dark = is_windows_dark_mode()
        self.dialogue = Dialogue()
        self._default_quotes = [row[0] for row in self.dialogue.pool("poke")]

        self.prefs: dict[str, Any] = {
            "size": DEFAULT_PET_SIZE,
            "opacity": 1.0,
            "soundEnabled": True,
            "pokeSound": "boing",
            "reviewAlertEnabled": True,
            "turnEndBubbleEnabled": True,
            "bubbleAutoHideSec": DEFAULT_BUBBLE_SECONDS,
            "customQuotes": self._default_quotes,
        }
        self.status: Optional[dict[str, Any]] = None
        self._frames = PortraitFrames()
        self._poll_suspended = False
        self._check_completion_at = 0.0
        self._handoff_pending = False
        self._override_expr: str = ""
        self._override_until: float = 0.0
        self._last_claude_hwnd: int = 0
        self._last_claude_pid: int = 0
        self._host_is_foreground: bool = True
        self._collapsed: bool = False
        self._hovered: bool = False
        self._active_settings_dlg: Optional[SettingsDialog] = None
        self._diag_enabled: bool = True
        self._last_diag_ts: float = 0.0
        self._last_diag_key: tuple[Any, ...] = ()
        self._last_paint_state: tuple[Any, ...] = ()
        self._follow_coalesce_pending: bool = False
        self._in_follow: bool = False
        self._drag_boost_until: float = 0.0
        self._poll_stop: bool = False
        self._poll_wake = threading.Event()
        self._poll_thread: Optional[threading.Thread] = None

        # Headroom ONLY on top & left so right=0px and bottom=0px clip cleanly into Claude's corner!
        self._pad_left = 24
        self._pad_top = 34

        # 60FPS spring squish & particles
        self._phase: float = 0.0
        self._work_phase: float = 0.0
        self._last_anim_tick = time.monotonic()
        self._scale_x: float = 1.0
        self._scale_y: float = 1.0
        self._vel_x: float = 0.0
        self._vel_y: float = 0.0
        self._particles: list[Particle] = []

        # Interaction state
        self._ambient_scene = ""
        self._opening_pending = True
        self._rage_marker = rage_mode_file()
        self._rage_turn = None
        self._rage_due = 0.0
        self._rage_observed = 0.0
        self._opening_until = 0.0
        self._last_quota_band: Optional[str] = None
        self._pending_quota_scene = ""
        self._revival = QuotaRevival()
        self._press_at: Optional[QtCore.QPointF] = None
        self._press_combo = False
        self._poke_motion = PokeMotion()

        # Turn / alert state
        self._was_thinking: bool = False
        self._thinking_stop_ts: float = 0.0
        self._turn_base_tokens: Optional[int] = None
        self._turn_base_conv_id: str = ""
        self._active_alert_key: str = ""
        self._dismissed_alerts: set[str] = set()
        self._polling: bool = False
        self._last_version: int = 0

        # Child windows (Claude dark/light adaptive, zero system tray icon!)
        self.feedback = Feedback(ASSETS_DIR / "sounds", self.prefs, shared=integrated_suite() is not None)
        self._motion = self.feedback.gemini().get("motionMode") != "system" or motion_enabled()
        self._check_prefs_at = 0.
        self._press_started = 0.
        self.bubble = SpeechBubbleWindow()
        self.bubble.configure(self.feedback.gemini().get("bubbleScale",1), self._motion)
        self.bubble.clicked.connect(self._advance_poke_bubble)
        if QtGui.QGuiApplication.platformName() == "windows":
            apply_no_activate_style(int(self.bubble.winId()))
        self.detail_card = DetailCardPopup(self._dark, self.dialogue)
        self.detail_card.open_dashboard.connect(self.open_dashboard)
        self.detail_card.copy_handoff.connect(self.copy_smart_handoff)
        self.detail_card.open_settings.connect(self.open_settings_dialog)
        self.detail_card.collapse_in_window.connect(self.collapse_to_corner_tab)
        self.dashboard: Optional[DashboardWindow] = None

        self.status_fetched.connect(self._on_status_received)
        self.handoff_fetched.connect(self._finish_handoff)
        self.win_event_ping.connect(self._on_win_event_ping, QtCore.Qt.ConnectionType.QueuedConnection)

        res = self.bridge.get_json("/api/prefs")
        if res and res.get("ok") and isinstance(res.get("prefs"), dict):
            self.prefs.update(res["prefs"])
        self._resize_for_prefs()

        # Real-time Win32 event hooks for 0.03ms synchronous drag & hybrid layer bonding!
        self._drag_boost_timer = QtCore.QTimer(self)
        self._drag_boost_timer.timeout.connect(self._tick_drag_boost)

        self._anim_timer = QtCore.QTimer(self)
        self._anim_timer.timeout.connect(self._tick_animation)

        self._track_timer = QtCore.QTimer(self)
        self._track_timer.timeout.connect(self._tick_window_follow)
        self._track_timer.start(600)

        self._poll_timer = QtCore.QTimer(self)
        self._poll_timer.timeout.connect(self._trigger_async_poll)
        self._poll_timer.start(3500)

        self.tracker.install_event_hooks(self._on_raw_win_event)
        self._tick_window_follow()
        if not self._poll_suspended:
            self._trigger_async_poll()

    def _has_active_kinetic(self) -> bool:
        return bool(
            self._poke_motion.phase
            or self._particles
            or abs(1.0 - self._scale_x) > 0.002
            or abs(1.0 - self._scale_y) > 0.002
            or abs(self._vel_x) > 0.001
            or abs(self._vel_y) > 0.001
        )

    def _is_working_motion(self) -> bool:
        return bool(
            self._motion
            and not self._collapsed
            and not self._poke_motion.phase
            and self._effective_expr() == "think"
            and self.tracker.last_layer_mode != "sandwiched-covered"
            and getattr(self.tracker, "fully_covered", False) is not True
        )

    def _wake_animation(self) -> None:
        self._last_paint_state = ()
        if not self.isVisible() or self._collapsed or self.tracker.fully_covered is True:
            return
        self._last_anim_tick = time.monotonic()
        working = self._is_working_motion()
        target = 16 if (self._motion and self._has_active_kinetic()) else (
            33 if working else (
                50 if (self._motion and (self._host_is_foreground or self._hovered)
                       and self.tracker.last_layer_mode != "sandwiched-covered") else 1000
            )
        )
        if not self._anim_timer.isActive() or self._anim_timer.interval() != target:
            self._anim_timer.start(target)
        self.update()

    def _on_timed_state_edge(self) -> None:
        if not self.isVisible():
            return
        self._present_ambient()
        self._last_paint_state = ()
        self.update()

    def _sync_poll_interval(self) -> None:
        if self._poll_stop or not (self._poll_timer.isActive() or self._poll_suspended):
            return
        hidden = not self.isVisible() or self._collapsed or self.tracker.fully_covered is True
        if hidden and self.feedback.shared:
            # Check the shared sound preference while suspended without polling conversation data.
            now = time.monotonic()
            if self._poll_suspended and now < self._check_completion_at:
                return
            self._check_completion_at = now + 5.
            if not self.feedback.gemini().get("completionSound"):
                self._poll_timer.stop()
                self._poll_suspended = True
                return
        if self._poll_suspended:
            self._poll_suspended = False
            self._last_version = 0
            self._poll_timer.start(3500)
            self._trigger_async_poll()
        busy = bool(
            self._was_thinking
            or (self.status or {}).get("isThinking")
            or (self.status or {}).get("waitingAlerts")
            or self.detail_card.isVisible()
            or (self.dashboard and self.dashboard.isVisible())
        )
        if hidden:
            target = 12000
        elif busy:
            target = 950 if self._host_is_foreground else 1500
        elif self._host_is_foreground and self.tracker.last_layer_mode != "sandwiched-covered":
            target = 2500
        else:
            target = 8000
        if self._poll_timer.interval() != target:
            self._poll_timer.setInterval(target)

    def showEvent(self, event: QtGui.QShowEvent) -> None:
        super().showEvent(event)
        apply_no_activate_style(int(self.winId()))

    def enterEvent(self, event: QtGui.QEnterEvent) -> None:
        self._hovered = True
        if self._collapsed:
            self.update()
        else:
            self._wake_animation()
        super().enterEvent(event)

    def leaveEvent(self, event: QtCore.QEvent) -> None:
        self._hovered = False
        if self._press_at is not None:
            self._cancel_poke()
        if self._collapsed:
            self.update()
        else:
            self._wake_animation()
        super().leaveEvent(event)

    def _resize_for_prefs(self) -> None:
        if self._collapsed:
            self.setFixedSize(30, 30)
            self.setWindowOpacity(1.0)
            self.setToolTip("点击展开克劳德大小姐")
            return
        sz = int(self.prefs.get("size", DEFAULT_PET_SIZE))
        # Exact 0px padding on right and bottom so sprite sits flush-sliced in bottom-right corner!
        self.setFixedSize(sz + self._pad_left, sz + self._pad_top)
        self.setWindowOpacity(float(self.prefs.get("opacity", 1.0)))
        self.setToolTip("左键听对白 · 右键看用量 · 中键收起\nShift + 右键打开挂件设置")

    def _spawn_particles(self, count: int, festive: bool = False, origin: Optional[QtCore.QPointF] = None) -> None:
        if not self._motion:
            return
        cx = origin.x() if origin is not None else self._pad_left + (self.width() - self._pad_left)*.48
        cy = origin.y()-12 if origin is not None else self._pad_top + (self.height() - self._pad_top)*.25
        glyphs = ("✦","♥","✨","♪","★") if festive else ("><","✦","♥")
        colors = ("#a78bfa","#f472b6","#60a5fa","#fbbf24")
        now = time.monotonic()
        for i in range(count):
            self._particles.append(Particle(cx + random.uniform(-22,22), cy + random.uniform(-10,10),
                                            now, glyphs[i % len(glyphs)], QtGui.QColor(colors[i % 4])))
        self._wake_animation()

    def _set_temp_expr(self, expr: str, duration_sec: float) -> None:
        if quota_band(self.status) in QUOTA_FRAMES or self._revival.active(self.status):
            return
        self._override_expr = expr
        self._override_until = time.time() + duration_sec
        QtCore.QTimer.singleShot(max(20, int(duration_sec * 1000) + 30), self._on_timed_state_edge)
        self._wake_animation()

    def _is_overworked(self) -> bool:
        hour = time.localtime().tm_hour
        if 0 <= hour < 6:
            return True
        if not self.status:
            return False
        conv = self.status.get("activeConv") or {}
        return float(conv.get("contextPct") or 0) >= 80.0

    def _effective_expr(self) -> str:
        now = time.time()
        if self.status and self.status.get("waitingAlerts"):
            return "strict"
        if self._revival.active(self.status):
            return "revived"
        frame = QUOTA_FRAMES.get(quota_band(self.status))
        if frame:
            return frame
        if self._override_expr and now < self._override_until:
            return self._override_expr
        self._override_expr = ""
        if self.status:
            if self.status.get("isThinking"):
                return "think"
        if self._is_overworked():
            return "tired"
        return "idle"

    def _own_hwnds(self) -> set[int]:
        hwnds = {int(self.winId())}
        if self.bubble.isVisible():
            hwnds.add(int(self.bubble.winId()))
        if self.detail_card.isVisible():
            hwnds.add(int(self.detail_card.winId()))
        if self.dashboard and self.dashboard.isVisible():
            hwnds.add(int(self.dashboard.winId()))
        return hwnds

    def _position_bubble(self) -> None:
        if not self.bubble.isVisible():
            return
        left = below = False
        bw, bh = self.bubble.width(), self.bubble.height()
        bx = self.x() + self.width() - bw - 12
        by = self.y() + self._pad_top - bh + 4
        screen = QtGui.QGuiApplication.screenAt(self.geometry().center()) or QtGui.QGuiApplication.primaryScreen()
        if screen:
            avail = screen.availableGeometry()
            center_x = (self.x() + self._pad_left + self.x() + self.width())/2
            left = center_x < avail.center().x()
            below = avail.bottom()+1-self.y()-self.height() > self.y()+self._pad_top-avail.top()
            if left:
                bx = self.x() + self._pad_left + 12
            if below:
                by = self.y() + self.height() - 4
            bx = max(avail.left(), min(avail.right()+1-bw, bx))
            by = max(avail.top(), min(avail.bottom()+1-bh, by))
        if (left,below) != (self.bubble.left,self.bubble.below):
            self.bubble.configure(self.bubble._scale, self._motion, left, below)
        self.bubble.move(bx, by)
        if self._last_claude_hwnd:
            self.tracker.sync_bubble_layer(
                int(self.bubble.winId()),
                self._last_claude_hwnd,
                self._last_claude_pid,
                self._own_hwnds(),
            )

    def _on_win_event_ping(self) -> None:
        if self._follow_coalesce_pending:
            return
        self._follow_coalesce_pending = True
        QtCore.QTimer.singleShot(0, self._run_coalesced_follow)

    def _run_coalesced_follow(self) -> None:
        self._follow_coalesce_pending = False
        self._tick_window_follow()

    def _compute_target_phys_pos(self, right: int, bottom: int, target_dpr: float) -> tuple[int, int, int, int]:
        # The Qt fixed size describes the whole raster, including the room left
        # of the hair and soul. A layered HWND can retain its previous physical
        # extent after reconnect or a monitor change. Refit it instead of using
        # that stale extent to choose the next anchor.
        dpr = self.devicePixelRatioF() if self.isVisible() else target_dpr
        pixels = self.minimumSize() * dpr  # QSize rounds half-pixels exactly like Qt's backing store.
        phys_w, phys_h = pixels.width(), pixels.height()
        inset = 5 if self._collapsed else 0
        return right - phys_w - inset, bottom - phys_h - inset, phys_w, phys_h

    def _fast_drag_sync(self, hwnd: int) -> None:
        """Synchronous 0.03ms corner snap called directly inside WinEventProc during window drag/resize."""
        if not self.isVisible() or not hwnd:
            self._tick_window_follow()
            return
        rect = self.tracker._get_visible_rect(hwnd)
        if not rect or (rect[2] - rect[0]) < 460 or (rect[3] - rect[1]) < 360:
            self._tick_window_follow()
            return
        target_dpr = get_window_dpr(hwnd)
        phys_x, phys_y, phys_w, phys_h = self._compute_target_phys_pos(rect[2], rect[3], target_dpr)
        self.tracker.sync_bonded_layer(
            int(self.winId()), hwnd, self._last_claude_pid, phys_x, phys_y, phys_w, phys_h, self._own_hwnds()
        )
        concealed = getattr(self.tracker, "fully_covered", False) is True
        desired_opacity = 0.0 if concealed else (1.0 if self._collapsed else float(self.prefs.get("opacity", 1.0)))
        if abs(self.windowOpacity() - desired_opacity) > 0.005:
            self.setWindowOpacity(desired_opacity)
        if self.bubble.isVisible():
            if concealed:
                self.bubble.hide()
            else:
                self._position_bubble()

    def _tick_drag_boost(self) -> None:
        if time.monotonic() > self._drag_boost_until or not self._last_claude_hwnd:
            self._drag_boost_timer.stop()
            self._tick_window_follow()
            return
        self._fast_drag_sync(self._last_claude_hwnd)

    def _on_raw_win_event(self, event: int, hwnd: int) -> None:
        if event == EVENT_SYSTEM_MOVESIZESTART:
            if not self._last_claude_hwnd or hwnd == self._last_claude_hwnd:
                self._drag_boost_until = time.monotonic() + 30.0
                if not self._drag_boost_timer.isActive():
                    self._drag_boost_timer.start(6)
                self._tick_window_follow()
            return
        if event == EVENT_SYSTEM_MOVESIZEEND:
            if hwnd == self._last_claude_hwnd:
                self._drag_boost_until = time.monotonic() + 0.35
                if not self._drag_boost_timer.isActive():
                    self._drag_boost_timer.start(6)
                self._tick_window_follow()
            else:
                self._on_win_event_ping()
            return
        if event == EVENT_OBJECT_LOCATIONCHANGE:
            if self._last_claude_hwnd and hwnd == self._last_claude_hwnd and self.isVisible():
                self._drag_boost_until = max(self._drag_boost_until, time.monotonic() + 0.22)
                if not self._drag_boost_timer.isActive():
                    self._drag_boost_timer.start(6)
                self._fast_drag_sync(hwnd)
            else:
                self._on_win_event_ping()
            return
        if (
            event in (EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND, EVENT_OBJECT_REORDER)
            or not self._last_claude_hwnd
            or hwnd == self._last_claude_hwnd
        ):
            self._tick_window_follow()
        else:
            self._on_win_event_ping()

    def _hide_all_bound_ui(self) -> None:
        """Hide the bound windows and stop animation when the Claude host is unavailable."""
        self._reset_rage()
        if self.isVisible():
            self._cancel_poke()
            self.feedback.suspend()
            self.dialogue.clear_reply()
        self._ambient_scene = ""
        if self._drag_boost_timer.isActive():
            self._drag_boost_timer.stop()
        if self._anim_timer.isActive():
            self._anim_timer.stop()
        if self.isVisible():
            self.hide()
            self._frames.clear()
        if self.bubble.isVisible():
            self.bubble.hide()
        if self.detail_card.isVisible():
            self.detail_card.hide()
        if self._active_settings_dlg and self._active_settings_dlg.isVisible():
            self._active_settings_dlg.reject()
        if self.dashboard and self.dashboard.isVisible():
            self.dashboard.hide()

    def _write_diag(self, win: Any, target_dpr: float) -> None:
        if not self._diag_enabled:
            return
        now = time.time()
        wid = int(self.winId())
        wrect = get_window_phys_rect(wid)
        c_rect = (win.left, win.top, win.right, win.bottom) if win else None
        key = (
            self._collapsed,
            win.hwnd if win else 0,
            c_rect,
            wrect,
            self.isVisible(),
            self._effective_expr(),
            self.tracker.last_layer_mode,
            self.tracker.last_insert_after,
        )
        if key == self._last_diag_key:
            return
        if (now - self._last_diag_ts) < 0.8:
            return
        self._last_diag_key = key
        self._last_diag_ts = now
        try:
            gap = (
                [c_rect[2] - wrect[2], c_rect[3] - wrect[3]]
                if (c_rect and wrect)
                else None
            )
            payload = {
                "pid": os.getpid(),
                "ts": time.strftime("%Y-%m-%dT%H:%M:%S"),
                "mode": "claude-native-only",
                "layerMode": self.tracker.last_layer_mode,
                "collapsed": self._collapsed,
                "foundClaude": bool(win),
                "claudeHwnd": win.hwnd if win else 0,
                "claudeTitle": win.title if win else "",
                "claudeDwmRect": list(c_rect) if c_rect else None,
                "widgetPhysRect": list(wrect) if wrect else None,
                "rightBottomGapPx": gap,
                "targetDpr": round(target_dpr, 3),
                "widgetDpr": round(get_window_dpr(wid), 3),
                "visible": self.isVisible(),
                "effectiveExpr": self._effective_expr(),
                "lastInsertAfter": self.tracker.last_insert_after,
            }
            p = get_state_dir() / "widget_diag.json"
            p.parent.mkdir(parents=True, exist_ok=True)
            tmp = p.with_suffix(".tmp")
            tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(tmp, p)
        except Exception:
            pass

    def _tick_window_follow(self) -> None:
        if self._in_follow:
            return
        self._in_follow = True
        try:
            own_hwnds = self._own_hwnds()
            win = self.tracker.find_claude_window(own_hwnds)
            if not win:
                self._last_claude_hwnd = 0
                self._last_claude_pid = 0
                self._host_is_foreground = False
                self.tracker.sync_target_hooks(0)
                self.tracker.last_layer_mode = "hidden"
                self._hide_all_bound_ui()
                if self._track_timer.isActive() and self._track_timer.interval() != 2000:
                    self._track_timer.setInterval(2000)
                self._sync_poll_interval()
                self._write_diag(None, 1.0)
                return

            if win.hwnd != self._last_claude_hwnd:
                self._reset_rage()
            self._last_claude_hwnd = win.hwnd
            self._last_claude_pid = win.pid
            self._host_is_foreground = bool(getattr(win, "is_foreground", True))
            self.tracker.sync_target_hooks(win.pid)
            target_dpr = get_window_dpr(win.hwnd)
            wid = int(self.winId())
            phys_x, phys_y, phys_w, phys_h = self._compute_target_phys_pos(win.right, win.bottom, target_dpr)

            if not self.isVisible():
                # Pre-move BEFORE show() so first visible frame has 0px jump, then lock hybrid layer right after show()!
                self.tracker.fast_move_only(wid, phys_x, phys_y)
                self.show()
                apply_no_activate_style(wid)
                # Recompute with post-show DPI rect in case Claude is on a secondary monitor
                phys_x, phys_y, phys_w, phys_h = self._compute_target_phys_pos(win.right, win.bottom, target_dpr)

            self.tracker.sync_bonded_layer(wid, win.hwnd, win.pid, phys_x, phys_y, phys_w, phys_h, own_hwnds)
            concealed = getattr(self.tracker, "fully_covered", False) is True
            if not self._watching_host():
                self._reset_rage()
            desired_opacity = 0.0 if concealed else (1.0 if self._collapsed else float(self.prefs.get("opacity", 1.0)))
            if abs(self.windowOpacity() - desired_opacity) > 0.005:
                self.setWindowOpacity(desired_opacity)
            if concealed and self.bubble.isVisible():
                self.bubble.hide()
            if self._collapsed or concealed:
                if self._anim_timer.isActive():
                    self._anim_timer.stop()
            elif not self._anim_timer.isActive():
                self._wake_animation()

            track_ms = 500 if (self._host_is_foreground and self.tracker.last_layer_mode != "sandwiched-covered") else 1000
            if self._track_timer.isActive() and self._track_timer.interval() != track_ms:
                self._track_timer.setInterval(track_ms)
            self._sync_poll_interval()
            self._present_ambient()
            self._position_bubble()
            self._write_diag(win, target_dpr)
        finally:
            self._in_follow = False

    def _tick_animation(self) -> None:
        if not self.isVisible():
            return
        now = time.monotonic()
        if now >= self._check_prefs_at:
            self.feedback.sync_audio()
            settings = self.feedback.gemini()
            self._motion = settings.get("motionMode") != "system" or motion_enabled()
            if not self._motion:
                self._poke_motion.phase = ""
                self._particles.clear()
                self._scale_x = self._scale_y = 1.
                self._vel_x = self._vel_y = 0.
                self._phase = 0.
                self._work_phase = 0.
            self.bubble.configure(settings.get("bubbleScale", 1), self._motion)
            self._check_prefs_at = now + 1.0
        dt = now - self._last_anim_tick
        self._last_anim_tick = now
        if self._motion:
            self._particles = [pt for pt in self._particles if now - pt.started < .920]
            if self._poke_motion.phase:
                self._poke_motion.sample(now)
            kinetic = self._has_active_kinetic()
            working_bob = self._is_working_motion()
            idle_bob = (
                not working_bob
                and not self._collapsed
                and (self._host_is_foreground or self._hovered)
                and self.tracker.last_layer_mode != "sandwiched-covered"
            )
            if kinetic:
                self._vel_x = (self._vel_x + (1. - self._scale_x) * .22) * .72
                self._vel_y = (self._vel_y + (1. - self._scale_y) * .22) * .72
                self._scale_x += self._vel_x
                self._scale_y += self._vel_y
                if abs(1. - self._scale_x) <= 0.002 and abs(self._vel_x) <= 0.001:
                    self._scale_x, self._vel_x = 1., 0.
                if abs(1. - self._scale_y) <= 0.002 and abs(self._vel_y) <= 0.001:
                    self._scale_y, self._vel_y = 1., 0.
            else:
                self._scale_x = self._scale_y = 1.
                self._vel_x = self._vel_y = 0.
            if working_bob:
                self._work_phase = (self._work_phase + min(dt, .1) / .68) % 1.0
                self._phase = 0.
            elif idle_bob:
                self._work_phase = 0.
                self._phase = (self._phase + min(dt, .1) * (2 * math.pi / 4.4)) % (2 * math.pi)
            else:
                self._work_phase = 0.
                self._phase = 0.
        else:
            kinetic = False
            working_bob = False
            idle_bob = False
        target_ms = 16 if kinetic else (33 if working_bob else (50 if idle_bob else 1000))
        if self._anim_timer.interval() != target_ms:
            self._anim_timer.setInterval(target_ms)
        paint_key = (
            self._collapsed,
            self._hovered,
            self._effective_expr(),
            kinetic,
            round(self._work_phase * 40) if working_bob else -1,
            round(math.cos(self._phase) * 16) if idle_bob else 16,
        )
        if kinetic or paint_key != self._last_paint_state:
            self._last_paint_state = paint_key
            self.update()

    def _poll_worker_loop(self) -> None:
        while not self._poll_stop:
            self._poll_wake.wait()
            self._poll_wake.clear()
            if self._poll_stop:
                break
            since_version = 0 if self._was_thinking or (self.status or {}).get("waitingAlerts") else self._last_version
            data = self.bridge.get_json(f"/api/status?summary=1&sinceVersion={since_version}", timeout=2.5)
            if not self._poll_stop:
                self.status_fetched.emit(data)

    def _trigger_async_poll(self) -> None:
        if self._polling or self._poll_stop or self._poll_suspended:
            return
        self._polling = True
        if self._poll_thread is None or not self._poll_thread.is_alive():
            self._poll_thread = threading.Thread(target=self._poll_worker_loop, daemon=True)
            self._poll_thread.start()
        self._poll_wake.set()

    def _on_status_received(self, data: Any) -> None:
        self._polling = False
        if not isinstance(data, dict) or not data.get("ok"):
            self._reset_rage()
            self._sync_poll_interval()
            return
        if data.get("unchanged"):
            # The server only returns an abbreviated response when no task is running.
            self._reset_rage()
            self._sync_poll_interval()
            return

        self._last_version = int(data.get("version") or 0)
        if self.status and (self.status.get("activeConv") or {}).get("id") != (data.get("activeConv") or {}).get("id"):
            self._cancel_poke()
            self._override_expr = ""
            self._ambient_scene = ""
            self._active_alert_key = ""
            self._last_quota_band = None
            self._pending_quota_scene = ""
            self._was_thinking = False
            self._thinking_stop_ts = 0.
            self._turn_base_tokens = None
            self._turn_base_conv_id = ""
            self.dialogue.clear_reply()
            self.bubble.hide()
        self.status = data
        self._revival.observe(data, watching=False)
        if self.detail_card.isVisible():
            self.detail_card.update_data(self.status, self.prefs)

        alerts = data.get("waitingAlerts") or []
        if not alerts or not self.prefs.get("reviewAlertEnabled", True):
            self._active_alert_key = ""
        band = quota_band(data)
        if band in QUOTA_FRAMES:
            self._override_expr = ""
        if band is None:
            self._pending_quota_scene = ""
        elif band != self._last_quota_band:
            self._last_quota_band = band
            self._pending_quota_scene = band if band in QUOTA_FRAMES else ""
        self._present_ambient()

        self._observe_rage(data)
        is_thinking = bool(data.get("isThinking"))
        active_conv = data.get("activeConv")
        if is_thinking:
            self._thinking_stop_ts = 0.0
            if not self._was_thinking:
                self._was_thinking = True
                if active_conv:
                    self._turn_base_tokens = int(active_conv.get("totalTokens") or 0)
                    self._turn_base_conv_id = str(active_conv.get("id") or "")
                else:
                    self._turn_base_tokens = None
                    self._turn_base_conv_id = ""
        elif self._was_thinking:
            now = time.time()
            if self._thinking_stop_ts == 0.0:
                self._thinking_stop_ts = now
            elif now - self._thinking_stop_ts >= 0.8:
                self._was_thinking = False
                self._thinking_stop_ts = 0.0
                if not alerts and self.prefs.get("turnEndBubbleEnabled", True):
                    self._on_turn_completed(active_conv)
        self._sync_poll_interval()
        self._last_paint_state = ()
        if self.isVisible():
            self._wake_animation()

    def _watching_host(self) -> bool:
        return (self.isVisible() and self._host_is_foreground and not self._collapsed
                and self.tracker.last_layer_mode != "sandwiched-covered"
                and self.tracker.fully_covered is not True and not self.detail_card.isVisible()
                and not self._active_settings_dlg and not (self.dashboard and self.dashboard.isVisible()))

    def _reset_rage(self) -> None:
        self._rage_turn = None
        if self._ambient_scene == "rage":
            self._ambient_scene = ""
            self.dialogue.clear_reply()
            self.bubble.hide()

    def _observe_rage(self, data: dict[str, Any]) -> None:
        turn = data.get("watchedTurnId")
        if (not turn or data.get("waitingAlerts") or quota_band(data) == "quotaEmpty"
                or not self._watching_host() or not self._rage_marker.is_file()):
            self._reset_rage()
            return
        # Only fresh status polls advance the clock. A stalled server or a sleeping
        # PC cannot accrue foreground time while we have no observations.
        now = time.monotonic()
        if self._rage_turn != turn or now - self._rage_observed > 8.0:
            self._reset_rage()
            self._rage_turn = turn
            self._rage_due = now + 20.0
        self._rage_observed = now
        replaceable = not self.bubble.isVisible() or self._ambient_scene in ("opening", "rage")
        if now >= self._rage_due and replaceable and self._press_at is None:
            self._show_ambient("rage")
            self._rage_due = now + 60.0

    def _present_ambient(self) -> None:
        if self._collapsed or not self.isVisible() or self.tracker.fully_covered is True or self.tracker.last_layer_mode == "sandwiched-covered":
            return
        alerts = (self.status or {}).get("waitingAlerts") or []
        if alerts and self.prefs.get("reviewAlertEnabled", True):
            top = alerts[0]
            key = f"{top.get('convId')}:{top.get('toolName')}:{top.get('kind')}"
            if key != self._active_alert_key and key not in self._dismissed_alerts:
                self._active_alert_key = key
                self._ambient_scene = ""
                self._override_expr = ""
                self._cancel_poke()
                self.dialogue.clear_reply()
                self.feedback.event("review_alert")
                if self._motion:
                    self._scale_x, self._scale_y = 1.10, 0.90
                    self._wake_animation()
                self.bubble.show_bubble(
                    self.dialogue.first("reviewTitle", project=top.get("projectName") or "Claude"),
                    f"{top.get('label', '有待处理的确认请求')}"
                    + (f"\n{top.get('summary', '')}" if top.get("summary") else ""),
                    self.dialogue.first("reviewFooter"), mode="alert", auto_hide_ms=4000, click_through=True,
                )
                self._position_bubble()
            return

        self._revival.observe(self.status, watching=not bool(alerts))
        obsolete = self._ambient_scene in QUOTA_FRAMES and self._ambient_scene != quota_band(self.status)
        reading_revival = self._ambient_scene == "quotaRevived"
        if obsolete or (reading_revival and (not self._revival.applies(self.status) or
                        (not self.bubble.isVisible() and time.monotonic() >= self._revival.reply_until))):
            self._ambient_scene = ""
            reading_revival = False
            self._override_expr = ""
            self.dialogue.clear_reply()
            self.bubble.hide()
        if self._opening_pending:
            self._opening_pending = False
            self._opening_until = time.monotonic() + 2.5
            QtCore.QTimer.singleShot(2525, self._on_timed_state_edge)
            self._show_ambient("opening")
        elif time.monotonic() >= self._opening_until and self._revival.start():
            self._override_expr = ""
            QtCore.QTimer.singleShot(5025, self._on_timed_state_edge)
            self._show_ambient("quotaRevived")
        elif self._revival.active(self.status) or reading_revival:
            return
        elif (self._pending_quota_scene and time.monotonic() >= self._opening_until
              and quota_band(self.status) == self._pending_quota_scene):
            event = self._pending_quota_scene
            self._pending_quota_scene = ""
            self._show_ambient(event)

    def _show_ambient(self, event: str) -> None:
        self._ambient_scene = event
        self._press_combo = False
        self.dialogue.reset_taps()
        if event == "opening":
            self._set_temp_expr("proud", 2.5)
        self._show_dialogue_line(self.dialogue.next(event)[0])

    def _on_turn_completed(self, conv: Optional[dict[str, Any]]) -> None:
        if self._revival.active(self.status) or self._revival.pending_until > time.monotonic():
            return
        if self._ambient_scene and self.bubble.isVisible() and (
            time.monotonic() < self._opening_until or self.dialogue.reply_state()["reply"] is not None
        ):
            return
        self._ambient_scene = ""
        self._set_temp_expr("proud", 3.8)
        if self._motion:
            self._scale_x, self._scale_y = 0.92, 1.10
        self._spawn_particles(6, festive=True)
        self.feedback.event("completion")

        if not self.isVisible():
            return
        body = self.dialogue.first("turnTitle")
        if conv and self._turn_base_tokens is not None and str(conv.get("id")) == self._turn_base_conv_id:
            delta = max(0, int(conv.get("totalTokens") or 0) - self._turn_base_tokens)
            if delta:
                body += f" 本轮消耗 {fmt_tokens(delta)}。"
        self.dialogue.clear_reply()
        self._show_dialogue_line(body)

    def _review_bubble_visible(self) -> bool:
        return bool(self._active_alert_key and self.bubble.isVisible() and self.bubble._mode == "alert")

    def _cancel_poke(self) -> None:
        self._press_at = None
        self.feedback.cancel_tap()
        self._press_combo = False
        self._poke_motion.phase = ""
        if self._override_expr in ("shy", "tsundere"):
            self._override_expr = ""
            self._override_until = 0.0
        self._scale_x = self._scale_y = 1.0
        self._vel_x = self._vel_y = 0.0
        self._particles.clear()
        self.dialogue.reset_taps()
        self.update()

    def _trigger_poke(self, combo: bool, origin: QtCore.QPointF) -> None:
        if self._review_bubble_visible():
            self._cancel_poke()
            return

        self.feedback.release(combo)
        if combo:
            self._set_temp_expr("tsundere", 2.2)
            self._spawn_particles(6, festive=True, origin=origin)
            self._show_dialogue("playful")
            if self._motion:
                self._poke_motion.start("combo")
                self._wake_animation()
            return

        self._set_temp_expr("shy", 1.15)
        self._spawn_particles(3, festive=False, origin=origin)
        self._advance_poke_bubble()
        # First-time native bubble layout can block the GUI thread. Start the
        # release clock once Qt can paint it, keeping the full rebound visible.
        if self._motion:
            self._poke_motion.start("poke")
            self._wake_animation()

    def _show_dialogue(self, event: str, **options) -> None:
        self._ambient_scene = ""
        lines = self.dialogue.next(event, **options)
        self._show_dialogue_line(lines[0])

    def _show_dialogue_line(self, line: str) -> None:
        self.bubble.show_bubble(
            "", line,
            auto_hide_ms=int(self.prefs.get("bubbleAutoHideSec", DEFAULT_BUBBLE_SECONDS)) * 1000,
        )
        self._position_bubble()

    def _advance_poke_bubble(self) -> None:
        if self._review_bubble_visible():
            return
        if self._ambient_scene == "opening" and self._pending_quota_scene and self._pending_quota_scene == quota_band(self.status):
            self._opening_until = 0.0
            self._present_ambient()
            return
        if (self._ambient_scene in QUOTA_FRAMES and self._ambient_scene != quota_band(self.status)
                or self._ambient_scene == "quotaRevived" and not self._revival.applies(self.status)):
            self._present_ambient()
            return
        line = self.dialogue.take_reply()
        if line is not None:
            self._show_dialogue_line(line)
            return
        self._ambient_scene = ""
        quotes = self.prefs.get("customQuotes") or self._default_quotes
        options = {"extra": quotes, "replace": True} if quotes != self._default_quotes else {}
        self._show_dialogue("poke", **options)

    def _save_prefs(self, patch: dict[str, Any]) -> None:
        self.prefs.update(patch)
        self.feedback.sync_audio()
        if not self.prefs.get("customQuotes"):
            self.prefs["customQuotes"] = self._default_quotes
        self._resize_for_prefs()
        self._tick_window_follow()
        threading.Thread(target=lambda: self.bridge.post_json("/api/prefs", patch), daemon=True).start()

    def collapse_to_corner_tab(self) -> None:
        self._collapsed = True
        self._cancel_poke()
        self.dialogue.clear_reply()
        self._ambient_scene = ""
        self.bubble.hide()
        self.detail_card.hide()
        self._particles.clear()
        self._resize_for_prefs()
        self._tick_window_follow()
        self.update()

    def expand_from_corner_tab(self) -> None:
        self._collapsed = False
        self._resize_for_prefs()
        self._tick_window_follow()
        self.update()

    def open_dashboard(self, tab: str = "overview") -> None:
        if not self.dashboard:
            self.dashboard = DashboardWindow(self.bridge, self._dark, self.dialogue)
        self.dashboard.open_tab(tab)

    def copy_smart_handoff(self) -> None:
        if self._poll_stop or self._handoff_pending:
            return
        conv_id = str(((self.status or {}).get("activeConv") or {}).get("id") or "")
        self._handoff_pending = True

        def fetch() -> None:
            try:
                result = self.bridge.get_json(f"/api/handoff-summary?convId={urllib.parse.quote(conv_id, safe='')}")
            except Exception:
                result = None
            if not self._poll_stop:
                try:
                    self.handoff_fetched.emit(conv_id, result)
                except RuntimeError:
                    pass  # The window may have been disposed while reading the local service.

        threading.Thread(target=fetch, daemon=True, name="jimi-handoff").start()

    @QtCore.Slot(str, object)
    def _finish_handoff(self, conv_id: str, res: Any) -> None:
        self._handoff_pending = False
        current = str(((self.status or {}).get("activeConv") or {}).get("id") or "")
        if self._poll_stop or current != conv_id:
            return
        ok = isinstance(res, dict) and bool(res.get("ok") and res.get("markdown"))
        if ok:
            QtWidgets.QApplication.clipboard().setText(str(res["markdown"]))
        if self._collapsed or self._review_bubble_visible():
            return
        self._ambient_scene = ""
        self.dialogue.clear_reply()
        if ok:
            self.bubble.show_bubble(
                "📋 已复制交接提示词！",
                f"已将「{res.get('projectName', 'Claude')}」的 Smart Handoff 写入剪贴板，可直接粘贴到新对话。",
                self.dialogue.first("handoffFooter"),
                mode="complete",
                auto_hide_ms=4000,
            )
        else:
            self.bubble.show_bubble("📋 交接提示词", "暂时没有可交接的会话，开始一段 Claude Code 会话后再试。",
                                    auto_hide_ms=3000)
        self._position_bubble()

    def open_settings_dialog(self) -> None:
        dlg = SettingsDialog(self.prefs, self._dark, shared=self.feedback.shared)
        self._active_settings_dlg = dlg
        dlg.prefs_changed.connect(self._save_prefs)
        dlg.test_sound_requested.connect(lambda snd: self.feedback.release(preview=snd))
        dlg.exec()
        self._active_settings_dlg = None

    def quit_gracefully(self) -> None:
        self._poll_stop = True
        self._poll_wake.set()
        self.feedback.suspend()
        self.tracker.uninstall_event_hooks()
        self._drag_boost_timer.stop()
        self._anim_timer.stop()
        self._track_timer.stop()
        self._poll_timer.stop()
        self.bubble.close()
        self.detail_card.close()
        if self._active_settings_dlg:
            self._active_settings_dlg.close()
        if self.dashboard:
            self.dashboard.close()
        self.bridge._close_conn()
        self.bridge.shutdown_if_owned()
        QtWidgets.QApplication.quit()

    def mousePressEvent(self, event: QtGui.QMouseEvent) -> None:
        if self._collapsed:
            self.expand_from_corner_tab()
            event.accept()
            return
        if event.button() == QtCore.Qt.MouseButton.LeftButton:
            if not self._review_bubble_visible():
                self._press_at = event.position()
                self._press_started = time.monotonic()
                self.feedback.press()
                self._press_combo = self.dialogue.register_tap()
                if self._motion:
                    self._poke_motion.start("press")
                self._wake_animation()
            event.accept()
        elif event.button() == QtCore.Qt.MouseButton.MiddleButton:
            self.collapse_to_corner_tab()
            event.accept()
        elif event.button() == QtCore.Qt.MouseButton.RightButton:
            if event.modifiers() & QtCore.Qt.KeyboardModifier.ShiftModifier:
                self.open_settings_dialog()
                event.accept()
                return
            opened = self.bridge.open_shared_overview()
            if opened is not False:
                if opened is None:
                    QtWidgets.QToolTip.showText(event.globalPosition().toPoint(), "暂时无法打开观察台。", self)
                event.accept()
                return
            self.detail_card.update_data(self.status, self.prefs)
            self.detail_card.adjustSize()
            cx = self.x() + self.width() - self.detail_card.width() - 6
            cy = self.y() + self._pad_top - self.detail_card.height() + 4
            screen = QtGui.QGuiApplication.screenAt(self.geometry().center()) or QtGui.QGuiApplication.primaryScreen()
            if screen:
                avail = screen.availableGeometry()
                cx = max(avail.left() + 8, min(avail.right() - self.detail_card.width() - 8, cx))
                if cy < avail.top() + 8:
                    cy = avail.top() + 12
            self.detail_card.move(cx, cy)
            self.detail_card.show()
            event.accept()

    def mouseMoveEvent(self, event: QtGui.QMouseEvent) -> None:
        if self._press_at is not None and self._outside_tap(event.position()):
            self._cancel_poke()
        event.accept()

    def event(self, event: QtCore.QEvent) -> bool:
        if (event.type() in (QtCore.QEvent.Type.UngrabMouse, QtCore.QEvent.Type.Hide)
                and getattr(self, "_press_at", None) is not None):
            self._cancel_poke()
        return super().event(event)

    def _outside_tap(self, position: QtCore.QPointF) -> bool:
        offset = position - self._press_at
        return (not self.rect().contains(position.toPoint()) or
                offset.x() * offset.x() + offset.y() * offset.y() >= 81)

    def mouseReleaseEvent(self, event: QtGui.QMouseEvent) -> None:
        if self._collapsed:
            event.accept()
            return
        if event.button() == QtCore.Qt.MouseButton.LeftButton and self._press_at is not None:
            if self._outside_tap(event.position()) or time.monotonic()-self._press_started >= .75:
                self._cancel_poke()
            else:
                self._press_at = None
                self._trigger_poke(self._press_combo, event.position())
                self._press_combo = False
                self.update()
            event.accept()

    def mouseDoubleClickEvent(self, event: QtGui.QMouseEvent) -> None:
        if self._collapsed:
            self.expand_from_corner_tab()
            event.accept()
            return
        if event.button() == QtCore.Qt.MouseButton.LeftButton:
            # Qt sends a double-click instead of the second press. Its release
            # still counts as a tap, so the third tap can trigger the combo.
            self.mousePressEvent(event)

    def _portrait_transform(self, size: int, now: float, dpr: float) -> QtGui.QTransform:
        half = size / 2
        outer_x, outer_y, inner_x, inner_y, angle, lift = self._poke_motion.sample(now)
        working = self._motion and not self._poke_motion.phase and self._effective_expr() == "think"
        bob = 1.25 * (math.cos(self._phase) - 1) if (self._motion and not self._poke_motion.phase and not working) else 0.
        pose = QtGui.QTransform()
        if working:
            wx, wy = working_motion_sample(self._work_phase, size)
            pose.translate(self.width(), self.height() + 2)
            pose.scale(wx, wy)
            pose.translate(-half, 0)
        else:
            pose.translate(self.width() - half, self.height() + bob + 2)
        pose.scale(self._scale_x * outer_x, self._scale_y * outer_y)
        pose.translate(0, lift - half)
        pose.scale(inner_x, inner_y)
        pose.rotate(angle)

        # The source drawing ends halfway through the hair and clothes. Keep both
        # ends of each cut edge beyond the window. Grow around the moving portrait
        # center so the original face still follows the press, bob and rotation.
        center = pose.map(QtCore.QPointF(0, 0))
        corner = pose.map(QtCore.QPointF(half, half))
        right = min(corner.x(), pose.map(QtCore.QPointF(half, -half)).x())
        bottom = min(corner.y(), pose.map(QtCore.QPointF(-half, half)).y())
        guard = 1.0 / dpr  # One physical pixel covers antialiasing and fractional DPI rounding.
        sx = max(1., (self.width() + guard - center.x()) / (right - center.x()))
        sy = max(1., (self.height() + guard - center.y()) / (bottom - center.y()))
        cover = QtGui.QTransform()
        cover.translate(center.x(), center.y())
        cover.scale(sx, sy)
        cover.translate(-center.x(), -center.y())
        return pose * cover

    def paintEvent(self, _event: QtGui.QPaintEvent) -> None:
        p = QtGui.QPainter(self)
        p.setRenderHint(QtGui.QPainter.RenderHint.Antialiasing, True)
        p.setRenderHint(QtGui.QPainter.RenderHint.SmoothPixmapTransform, True)

        if self._collapsed:
            alpha = 240 if self._hovered else 145
            bg = QtGui.QColor(46, 44, 41, alpha) if self._dark else QtGui.QColor(250, 245, 238, alpha)
            border = QtGui.QColor(217, 119, 87, 230 if self._hovered else 135)
            r = QtCore.QRectF(2.0, 2.0, self.width() - 4.0, self.height() - 4.0)
            p.setPen(QtGui.QPen(border, 1.4))
            p.setBrush(bg)
            p.drawRoundedRect(r, 9.0, 9.0)
            p.setPen(QtGui.QColor(229, 135, 103, 245 if self._hovered else 190))
            font = QtGui.QFont("Segoe UI Symbol", 11, QtGui.QFont.Weight.Bold)
            p.setFont(font)
            p.drawText(r, QtCore.Qt.AlignmentFlag.AlignCenter, "✿")
            return

        expr = self._effective_expr()
        pm = self._frames[expr]
        if pm and not pm.isNull():
            sz = int(self.prefs.get("size", DEFAULT_PET_SIZE))
            p.save()
            p.setWorldTransform(self._portrait_transform(sz, time.monotonic(), self.devicePixelRatioF()))
            target = QtCore.QRectF(-sz / 2, -sz / 2, sz, sz)
            p.drawPixmap(target, pm, QtCore.QRectF(pm.rect()))
            p.restore()

        now = time.monotonic()
        font = QtGui.QFont("Segoe UI Symbol")
        font.setPixelSize(14)
        font.setBold(True)
        p.setFont(font)
        for pt in self._particles:
            t = min(1., (now - pt.started) / .920)
            if t < .20:
                f = PARTICLE_CURVE.valueForProgress(t/.20)
                alpha, scale, y = f, .60 + .52*f, -10*f
            else:
                f = PARTICLE_CURVE.valueForProgress((t-.20)/.80)
                alpha, scale, y = 1-f, 1.12-.24*f, -10-38*f
            p.save()
            p.setOpacity(max(0.,min(1.,alpha)))
            p.setPen(pt.color)
            p.translate(pt.x,pt.y+y)
            p.scale(scale,scale)
            p.drawText(QtCore.QRectF(-14,-12,28,24),QtCore.Qt.AlignmentFlag.AlignCenter,pt.glyph)
            p.restore()


def _run_self_test(widget: ClaudeMascotWidget, out_dir: Path) -> None:
    widget._diag_enabled = False
    widget._drag_boost_timer.stop()
    widget._track_timer.stop()
    widget.tracker.uninstall_event_hooks()
    out_dir.mkdir(parents=True, exist_ok=True)
    report: dict[str, Any] = {"ok": True, "dark": widget._dark, "captures": []}

    def _grab(w: QtWidgets.QWidget, filename: str) -> None:
        w.repaint()
        QtWidgets.QApplication.processEvents()
        pm = w.grab()
        fp = out_dir / filename
        pm.save(str(fp), "PNG")
        report["captures"].append({"file": filename, "width": pm.width(), "height": pm.height()})

    widget.prefs["soundEnabled"] = False
    widget._collapsed = False
    widget._resize_for_prefs()
    widget.move(120, 260)
    widget.show()
    QtWidgets.QApplication.processEvents()

    data = widget.bridge.get_json("/api/status?refresh=1", timeout=4.0)
    if data:
        widget._on_status_received(data)
    QtWidgets.QApplication.processEvents()

    live_status, widget.status = widget.status, None
    for idx, expr in enumerate(FRAMES, start=1):
        widget._set_temp_expr(expr, 5.0)
        if expr == "tsundere":
            widget._spawn_particles(6, festive=True)
        else:
            widget._particles.clear()
        _grab(widget, f"{idx:02}_chibi_{expr}.png")
    widget.status = live_status
    widget._override_expr = ""
    widget._particles.clear()

    widget.dialogue.clear_reply()
    widget._advance_poke_bubble()
    _grab(widget.bubble, "08_bubble_quote_dark.png")
    widget.dialogue.clear_reply()
    widget._show_dialogue("playful")
    _grab(widget.bubble, "09_bubble_combo_dark.png")

    widget.bubble.show_bubble(
        widget.dialogue.first("reviewTitle", project="OI"),
        "终端命令待授权\nnpm run build",
        widget.dialogue.first("reviewFooter"),
        mode="alert",
        auto_hide_ms=0,
        click_through=False,
    )
    _grab(widget.bubble, "10_bubble_alert_dark.png")
    widget.bubble.hide()

    widget.detail_card.update_data(widget.status, widget.prefs)
    widget.detail_card.adjustSize()
    widget.detail_card.move(140, 80)
    widget.detail_card.show()
    QtWidgets.QApplication.processEvents()
    _grab(widget.detail_card, "11_detail_card_dark.png")
    widget.detail_card.hide()

    dlg = SettingsDialog(widget.prefs, widget._dark, shared=widget.feedback.shared)
    dlg.move(140, 80)
    dlg.show()
    QtWidgets.QApplication.processEvents()
    _grab(dlg, "12_settings_dialog_dark.png")
    dlg.close()

    widget.open_dashboard("overview")
    assert widget.dashboard is not None
    widget.dashboard.wait_idle()
    _grab(widget.dashboard, "13_dashboard_overview_dark.png")

    widget.dashboard.tabs.setCurrentIndex(1)
    QtWidgets.QApplication.processEvents()
    _grab(widget.dashboard, "14_dashboard_heatmap_dark.png")

    widget._collapsed = True
    widget._resize_for_prefs()
    _grab(widget, "15_collapsed_corner_tab.png")

    (out_dir / "self_test_report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    widget.quit_gracefully()


def main() -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--managed-by-mcp", action="store_true")
    parser.add_argument("--parent-pid", type=int, default=0)
    parser.add_argument("--claude-pid", type=int, default=0)
    parser.add_argument("--self-test-dir", type=str, default="")
    args, _unknown = parser.parse_known_args()

    is_self_test = bool(args.self_test_dir)
    mutex_name = (
        f"Local\\ClaudeObserverWidgetSelfTest_{os.getpid()}"
        if is_self_test
        else "Local\\ClaudeObserverWidgetSingleInstanceV1"
    )
    mutex = acquire_single_instance_mutex(mutex_name)
    if mutex is None:
        # mcp_server.cjs retries later on this code, e.g. while the previous widget is still closing.
        return EXIT_ALREADY_RUNNING

    QtGui.QGuiApplication.setHighDpiScaleFactorRoundingPolicy(
        QtCore.Qt.HighDpiScaleFactorRoundingPolicy.PassThrough
    )
    app = QtWidgets.QApplication(sys.argv)
    app.setQuitOnLastWindowClosed(False)
    app.setApplicationName("Claude Observer")
    app.setWindowIcon(QtGui.QIcon(str(ASSETS_DIR / "logo.png")))

    bridge = LocalServerBridge()
    if not bridge.ensure_started():
        if sys.stderr:  # captured into mcp.log by mcp_server.cjs
            sys.stderr.write(f"claude-observer: local HTTP server ({SERVER_SCRIPT}) did not start within 8 s\n")
        return 1

    widget = ClaudeMascotWidget(bridge)

    if not is_self_test:
        parent_pid = int(args.parent_pid or 0)
        claude_pid = int(args.claude_pid or 0)
        watchdog = QtCore.QTimer(widget)

        def _check_hosts() -> None:
            if parent_pid > 0 and not is_pid_alive(parent_pid):
                watchdog.stop()
                widget.quit_gracefully()
                return
            if claude_pid > 0 and not is_pid_alive(claude_pid):
                watchdog.stop()
                widget.quit_gracefully()
                return
            if not any_claude_process_alive():
                watchdog.stop()
                widget.quit_gracefully()

        watchdog.timeout.connect(_check_hosts)
        watchdog.start(1000)

    if is_self_test:
        QtCore.QTimer.singleShot(250, lambda: _run_self_test(widget, Path(args.self_test_dir)))

    try:
        return app.exec()
    finally:
        widget.dialogue.close()
        bridge.shutdown_if_owned()
        # Destroy each independent tool window while its GUI backend is still alive.
        for view in app.topLevelWidgets():
            view.close()
            view.deleteLater()
        QtCore.QCoreApplication.sendPostedEvents(None, QtCore.QEvent.Type.DeferredDelete)
        app.shutdown()


if __name__ == "__main__":
    raise SystemExit(main())
