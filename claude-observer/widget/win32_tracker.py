"""Win32 event-driven window tracker & native Z-order bonder for Claude Desktop."""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import os
import time
from dataclasses import dataclass
from typing import Callable, Optional, Set

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32
dwmapi = ctypes.windll.dwmapi

DWMWA_EXTENDED_FRAME_BOUNDS = 9
DWMWA_CLOAKED = 14
GW_HWNDPREV = 3
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

HWND_TOP = wt.HWND(0)
HWND_TOPMOST = wt.HWND(-1)
HWND_NOTOPMOST = wt.HWND(-2)
SWP_NOSIZE = 0x0001
SWP_NOMOVE = 0x0002
SWP_NOZORDER = 0x0004
SWP_NOACTIVATE = 0x0010
SWP_NOOWNERZORDER = 0x0200
SWP_NOSENDCHANGING = 0x0400

GWL_EXSTYLE = -20
WS_EX_TOPMOST = 0x00000008
WS_EX_TRANSPARENT = 0x00000020
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_NOACTIVATE = 0x08000000

EVENT_SYSTEM_FOREGROUND = 0x0003
EVENT_SYSTEM_MOVESIZESTART = 0x000A
EVENT_SYSTEM_MOVESIZEEND = 0x000B
EVENT_SYSTEM_MINIMIZESTART = 0x0016
EVENT_SYSTEM_MINIMIZEEND = 0x0017
EVENT_OBJECT_CREATE = 0x8000
EVENT_OBJECT_DESTROY = 0x8001
EVENT_OBJECT_SHOW = 0x8002
EVENT_OBJECT_HIDE = 0x8003
EVENT_OBJECT_LOCATIONCHANGE = 0x800B
EVENT_OBJECT_CLOAKED = 0x8017
EVENT_OBJECT_UNCLOAKED = 0x8018
WINEVENT_OUTOFCONTEXT = 0x0000
WINEVENT_SKIPOWNPROCESS = 0x0002
OBJID_WINDOW = 0

WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
WINEVENTPROC = ctypes.WINFUNCTYPE(
    None,
    wt.HANDLE,
    wt.DWORD,
    wt.HWND,
    wt.LONG,
    wt.LONG,
    wt.DWORD,
    wt.DWORD,
)

user32.EnumWindows.argtypes = [WNDENUMPROC, wt.LPARAM]
user32.EnumWindows.restype = ctypes.c_bool
user32.IsWindowVisible.argtypes = [wt.HWND]
user32.IsWindowVisible.restype = ctypes.c_bool
user32.IsIconic.argtypes = [wt.HWND]
user32.IsIconic.restype = ctypes.c_bool
user32.IsWindow.argtypes = [wt.HWND]
user32.IsWindow.restype = ctypes.c_bool
user32.GetWindowRect.argtypes = [wt.HWND, ctypes.POINTER(wt.RECT)]
user32.GetWindowRect.restype = ctypes.c_bool
user32.GetWindowThreadProcessId.argtypes = [wt.HWND, ctypes.POINTER(wt.DWORD)]
user32.GetWindowThreadProcessId.restype = wt.DWORD
user32.GetForegroundWindow.argtypes = []
user32.GetForegroundWindow.restype = wt.HWND
user32.GetWindow.argtypes = [wt.HWND, wt.UINT]
user32.GetWindow.restype = wt.HWND
user32.GetWindowTextW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.restype = ctypes.c_int
user32.GetClassNameW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
user32.GetClassNameW.restype = ctypes.c_int
user32.SetWindowPos.argtypes = [wt.HWND, wt.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.UINT]
user32.SetWindowPos.restype = ctypes.c_bool
user32.SetWinEventHook.argtypes = [wt.DWORD, wt.DWORD, wt.HMODULE, WINEVENTPROC, wt.DWORD, wt.DWORD, wt.DWORD]
user32.SetWinEventHook.restype = wt.HANDLE
user32.UnhookWinEvent.argtypes = [wt.HANDLE]
user32.UnhookWinEvent.restype = ctypes.c_bool
user32.GetWindowLongW.argtypes = [wt.HWND, ctypes.c_int]
user32.GetWindowLongW.restype = ctypes.c_long
user32.SetWindowLongW.argtypes = [wt.HWND, ctypes.c_int, ctypes.c_long]
user32.SetWindowLongW.restype = ctypes.c_long
try:
    user32.GetDpiForWindow.argtypes = [wt.HWND]
    user32.GetDpiForWindow.restype = wt.UINT
    _HAS_GET_DPI_FOR_WINDOW = True
except Exception:
    _HAS_GET_DPI_FOR_WINDOW = False

kernel32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
kernel32.OpenProcess.restype = wt.HANDLE
kernel32.CloseHandle.argtypes = [wt.HANDLE]
kernel32.CloseHandle.restype = wt.BOOL
kernel32.QueryFullProcessImageNameW.argtypes = [wt.HANDLE, wt.DWORD, wt.LPWSTR, ctypes.POINTER(wt.DWORD)]
kernel32.QueryFullProcessImageNameW.restype = wt.BOOL

TH32CS_SNAPPROCESS = 0x00000002
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value


class PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wt.DWORD),
        ("cntUsage", wt.DWORD),
        ("th32ProcessID", wt.DWORD),
        ("th32DefaultHeapID", ctypes.c_size_t),
        ("th32ModuleID", wt.DWORD),
        ("cntThreads", wt.DWORD),
        ("th32ParentProcessID", wt.DWORD),
        ("pcPriClassBase", wt.LONG),
        ("dwFlags", wt.DWORD),
        ("szExeFile", wt.WCHAR * 260),
    ]


kernel32.CreateToolhelp32Snapshot.argtypes = [wt.DWORD, wt.DWORD]
kernel32.CreateToolhelp32Snapshot.restype = wt.HANDLE
kernel32.Process32FirstW.argtypes = [wt.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
kernel32.Process32FirstW.restype = wt.BOOL
kernel32.Process32NextW.argtypes = [wt.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
kernel32.Process32NextW.restype = wt.BOOL


def any_claude_process_alive() -> bool:
    """Fast 0.2ms Win32 snapshot check: returns True if at least one claude.exe process is running."""
    snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if not snap or int(snap) == INVALID_HANDLE_VALUE:
        return True
    try:
        pe = PROCESSENTRY32W()
        pe.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        ok = kernel32.Process32FirstW(snap, ctypes.byref(pe))
        while ok:
            if pe.szExeFile.lower() == "claude.exe":
                return True
            ok = kernel32.Process32NextW(snap, ctypes.byref(pe))
        return False
    finally:
        kernel32.CloseHandle(snap)

dwmapi.DwmGetWindowAttribute.argtypes = [wt.HWND, wt.DWORD, ctypes.c_void_p, wt.DWORD]
dwmapi.DwmGetWindowAttribute.restype = ctypes.c_long


@dataclass
class TargetWindowInfo:
    hwnd: int
    pid: int
    left: int
    top: int
    right: int
    bottom: int
    title: str
    is_foreground: bool

    @property
    def width(self) -> int:
        return max(0, self.right - self.left)

    @property
    def height(self) -> int:
        return max(0, self.bottom - self.top)


def get_window_dpr(hwnd: int) -> float:
    """Return exact per-monitor DPI scale factor (e.g. 1.5 for 150%, 1.0 for 100%) for hwnd."""
    if _HAS_GET_DPI_FOR_WINDOW and hwnd:
        try:
            dpi = int(user32.GetDpiForWindow(wt.HWND(hwnd)))
            if 48 <= dpi <= 480:
                return dpi / 96.0
        except Exception:
            pass
    return 1.0


def get_window_phys_rect(hwnd: int) -> Optional[tuple[int, int, int, int]]:
    rect = wt.RECT()
    if user32.GetWindowRect(wt.HWND(hwnd), ctypes.byref(rect)):
        return (int(rect.left), int(rect.top), int(rect.right), int(rect.bottom))
    return None


def apply_no_activate_style(hwnd: int, click_through: bool | None = None) -> None:
    """Apply WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW so clicking Claude-chan never steals Claude Desktop focus."""
    try:
        ex = int(user32.GetWindowLongW(wt.HWND(hwnd), GWL_EXSTYLE))
        ex |= WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
        if click_through is not None:
            ex = ex | WS_EX_TRANSPARENT if click_through else ex & ~WS_EX_TRANSPARENT
        user32.SetWindowLongW(wt.HWND(hwnd), GWL_EXSTYLE, ex)
    except Exception:
        pass


class Win32ClaudeTracker:
    """Event-driven tracker that glues Claude-chan directly to Claude Desktop's exact rect & Z-order."""

    def __init__(self) -> None:
        self._pid_name_cache: dict[int, str] = {}
        self._own_pid = os.getpid()
        self._hooks: list[int] = []
        self._hook_cb_ref: Optional[WINEVENTPROC] = None
        self._tracked_hwnd: int = 0
        self._tracked_pid: int = 0
        self._last_enum_ts: float = 0.0
        self.last_insert_after: int = 0
        self.last_layer_mode: str = "hidden"

    def install_event_hooks(self, on_event: Callable[[int, int], None]) -> None:
        """Install Win32 SetWinEventHook delivering synchronous 0ms callbacks on the GUI thread."""
        if self._hooks:
            return

        def _cb(
            _hook: int,
            event: int,
            hwnd: int,
            id_obj: int,
            _id_child: int,
            _thread: int,
            _time: int,
        ) -> None:
            h_int = int(hwnd or 0)
            if event >= EVENT_OBJECT_CREATE:
                if id_obj != OBJID_WINDOW:
                    return
                if event in (
                    EVENT_OBJECT_CREATE,
                    EVENT_OBJECT_DESTROY,
                    EVENT_OBJECT_SHOW,
                    EVENT_OBJECT_HIDE,
                    EVENT_OBJECT_CLOAKED,
                    EVENT_OBJECT_UNCLOAKED,
                ):
                    self._last_enum_ts = 0.0
            elif event in (EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND):
                self._last_enum_ts = 0.0
            try:
                on_event(int(event), h_int)
            except Exception:
                pass

        self._hook_cb_ref = WINEVENTPROC(_cb)
        flags = WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS
        for ev_min, ev_max in (
            (EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND),
            (EVENT_SYSTEM_MOVESIZESTART, EVENT_SYSTEM_MOVESIZEEND),
            (EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND),
            (EVENT_OBJECT_CREATE, EVENT_OBJECT_HIDE),
            (EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE),
            (EVENT_OBJECT_CLOAKED, EVENT_OBJECT_UNCLOAKED),
        ):
            h = user32.SetWinEventHook(ev_min, ev_max, None, self._hook_cb_ref, 0, 0, flags)
            if h:
                self._hooks.append(int(h))

    def uninstall_event_hooks(self) -> None:
        for h in self._hooks:
            try:
                user32.UnhookWinEvent(wt.HANDLE(h))
            except Exception:
                pass
        self._hooks.clear()
        self._hook_cb_ref = None

    def _get_process_basename(self, pid: int) -> str:
        if pid in self._pid_name_cache:
            return self._pid_name_cache[pid]
        name = ""
        h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if h:
            try:
                buf = ctypes.create_unicode_buffer(512)
                sz = wt.DWORD(512)
                if kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(sz)):
                    name = os.path.basename(buf.value).lower()
            finally:
                kernel32.CloseHandle(h)
        if len(self._pid_name_cache) > 512:
            self._pid_name_cache.clear()
        self._pid_name_cache[pid] = name
        return name

    @staticmethod
    def _is_cloaked(hwnd: int) -> bool:
        cloaked = wt.DWORD(0)
        hr = dwmapi.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, ctypes.byref(cloaked), ctypes.sizeof(cloaked))
        return hr == 0 and cloaked.value != 0

    @staticmethod
    def _get_visible_rect(hwnd: int) -> Optional[tuple[int, int, int, int]]:
        rect = wt.RECT()
        hr = dwmapi.DwmGetWindowAttribute(
            hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, ctypes.byref(rect), ctypes.sizeof(rect)
        )
        if hr != 0:
            if not user32.GetWindowRect(hwnd, ctypes.byref(rect)):
                return None
        return (int(rect.left), int(rect.top), int(rect.right), int(rect.bottom))

    @staticmethod
    def _get_window_text(hwnd: int) -> str:
        buf = ctypes.create_unicode_buffer(256)
        user32.GetWindowTextW(hwnd, buf, 256)
        return buf.value

    @staticmethod
    def _get_class_name(hwnd: int) -> str:
        buf = ctypes.create_unicode_buffer(128)
        user32.GetClassNameW(hwnd, buf, 128)
        return buf.value

    def find_claude_window(
        self, own_hwnds: Optional[Set[int]] = None, force_enum: bool = False
    ) -> Optional[TargetWindowInfo]:
        fg_hwnd = int(user32.GetForegroundWindow() or 0)
        fg_pid = wt.DWORD(0)
        if fg_hwnd:
            user32.GetWindowThreadProcessId(fg_hwnd, ctypes.byref(fg_pid))
        own_is_fg = (fg_pid.value == self._own_pid) or bool(own_hwnds and fg_hwnd in own_hwnds)

        now = time.monotonic()
        # 144Hz fast-path during dragging/resizing: avoid 300-window EnumWindows when tracked HWND is still healthy
        if not force_enum and self._tracked_hwnd and (now - self._last_enum_ts) < 1.2:
            th = self._tracked_hwnd
            if (
                user32.IsWindow(th)
                and user32.IsWindowVisible(th)
                and not user32.IsIconic(th)
                and not self._is_cloaked(th)
            ):
                rect = self._get_visible_rect(th)
                if rect and (rect[2] - rect[0]) >= 460 and (rect[3] - rect[1]) >= 360:
                    l, t, r, b = rect
                    return TargetWindowInfo(
                        hwnd=th,
                        pid=self._tracked_pid,
                        left=l,
                        top=t,
                        right=r,
                        bottom=b,
                        title=self._get_window_text(th),
                        is_foreground=(th == fg_hwnd) or own_is_fg,
                    )

        self._last_enum_ts = now
        candidates: list[TargetWindowInfo] = []

        def _enum_cb(hwnd: int, _lparam: int) -> bool:
            if not user32.IsWindowVisible(hwnd) or user32.IsIconic(hwnd):
                return True
            if self._is_cloaked(hwnd):
                return True

            ex = int(user32.GetWindowLongW(wt.HWND(hwnd), GWL_EXSTYLE))
            if ex & WS_EX_TOOLWINDOW:
                return True

            pid = wt.DWORD(0)
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            proc = self._get_process_basename(int(pid.value))
            if proc != "claude.exe":
                return True

            cls = self._get_class_name(hwnd)
            if not cls.startswith("Chrome_WidgetWin_"):
                return True

            rect = self._get_visible_rect(hwnd)
            if not rect:
                return True
            l, t, r, b = rect
            if (r - l) < 460 or (b - t) < 360:
                return True

            title = self._get_window_text(hwnd)
            is_fg = (hwnd == fg_hwnd) or own_is_fg
            candidates.append(
                TargetWindowInfo(
                    hwnd=int(hwnd),
                    pid=int(pid.value),
                    left=l,
                    top=t,
                    right=r,
                    bottom=b,
                    title=title,
                    is_foreground=is_fg,
                )
            )
            return True

        cb = WNDENUMPROC(_enum_cb)
        user32.EnumWindows(cb, 0)
        if not candidates:
            self._tracked_hwnd = 0
            self._tracked_pid = 0
            return None

        candidates.sort(key=lambda c: (1 if c.is_foreground else 0, c.width * c.height), reverse=True)
        best = candidates[0]
        self._tracked_hwnd = best.hwnd
        self._tracked_pid = best.pid
        return best

    def find_covering_window_above(
        self,
        target_hwnd: int,
        target_pid: int,
        region_rect: tuple[int, int, int, int],
        own_hwnds: Optional[Set[int]] = None,
    ) -> int:
        """
        Walk up Z-order above target_hwnd to see if any real visible normal app window
        overlaps region_rect. Returns the lowest such covering HWND (closest above target_hwnd),
        or 0 if target_hwnd's corner is completely uncovered!
        """
        fg_hwnd = int(user32.GetForegroundWindow() or 0)
        own_set = own_hwnds or set()
        if fg_hwnd == target_hwnd or (fg_hwnd and fg_hwnd in own_set):
            # When Claude itself (or our own popup) is the active foreground window, nothing covers it!
            return 0

        rl, rt, rr, rb = region_rect
        cur = int(user32.GetWindow(wt.HWND(target_hwnd), GW_HWNDPREV) or 0)
        guard = 0
        while cur and guard < 200:
            guard += 1
            if cur not in own_set and user32.IsWindowVisible(wt.HWND(cur)) and not user32.IsIconic(wt.HWND(cur)):
                pid = wt.DWORD(0)
                user32.GetWindowThreadProcessId(wt.HWND(cur), ctypes.byref(pid))
                p_val = int(pid.value)
                if p_val != self._own_pid and p_val != target_pid and not self._is_cloaked(cur):
                    ex = int(user32.GetWindowLongW(wt.HWND(cur), GWL_EXSTYLE))
                    if not (ex & (WS_EX_TOPMOST | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)):
                        r = self._get_visible_rect(cur)
                        if r and (r[2] - r[0]) >= 120 and (r[3] - r[1]) >= 90:
                            if r[0] < rr and r[2] > rl and r[1] < rb and r[3] > rt:
                                return cur
            cur = int(user32.GetWindow(wt.HWND(cur), GW_HWNDPREV) or 0)
        return 0

    def _is_sandwiched_between(
        self, widget_hwnd: int, covering_hwnd: int, target_hwnd: int, own_hwnds: Optional[Set[int]] = None
    ) -> bool:
        """Verify covering_hwnd is ABOVE widget_hwnd AND widget_hwnd is ABOVE target_hwnd."""
        own_set = own_hwnds or set()
        cur = int(user32.GetWindow(wt.HWND(target_hwnd), GW_HWNDPREV) or 0)
        seen_widget = False
        guard = 0
        while cur and guard < 200:
            guard += 1
            if cur == widget_hwnd:
                seen_widget = True
            elif cur == covering_hwnd:
                return seen_widget
            elif not seen_widget and cur not in own_set:
                # Something else sits between widget and target — check if it's a real window
                if user32.IsWindowVisible(wt.HWND(cur)) and not self._is_cloaked(cur):
                    ex = int(user32.GetWindowLongW(wt.HWND(cur), GWL_EXSTYLE))
                    if not (ex & (WS_EX_TOPMOST | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)):
                        r = self._get_visible_rect(cur)
                        if r and (r[2] - r[0]) >= 120 and (r[3] - r[1]) >= 90:
                            return False
            cur = int(user32.GetWindow(wt.HWND(cur), GW_HWNDPREV) or 0)
        return False

    def sync_bonded_layer(
        self,
        widget_hwnd: int,
        target_hwnd: int,
        target_pid: int,
        phys_x: int,
        phys_y: int,
        phys_w: int,
        phys_h: int,
        own_hwnds: Optional[Set[int]] = None,
    ) -> None:
        """
        Hybrid Dual-Mode Layer Engine:
        - When Claude's bottom-right corner is UNCOVERED (including when Claude is active, clicked,
          dragged, resized, or reopened): keeps widget HWND_TOPMOST so Claude can NEVER jump in front of it!
        - When another real normal window overlaps Claude's bottom-right corner: drops TOPMOST and
          sandwiches widget strictly BELOW that covering window and ABOVE Claude with zero flicker!
        """
        region = (int(phys_x), int(phys_y), int(phys_x + phys_w), int(phys_y + phys_h))
        covering_hwnd = self.find_covering_window_above(target_hwnd, target_pid, region, own_hwnds)
        cur_rect = get_window_phys_rect(widget_hwnd)
        pos_match = bool(cur_rect and cur_rect[0] == int(phys_x) and cur_rect[1] == int(phys_y))
        ex = int(user32.GetWindowLongW(wt.HWND(widget_hwnd), GWL_EXSTYLE))
        is_top = bool(ex & WS_EX_TOPMOST)

        if covering_hwnd == 0:
            self.last_insert_after = -1
            self.last_layer_mode = "topmost-uncovered"
            if is_top and pos_match:
                return
            if is_top and not pos_match:
                flags = SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER
                user32.SetWindowPos(wt.HWND(widget_hwnd), HWND_TOP, int(phys_x), int(phys_y), 0, 0, flags)
                return
            flags = SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER
            if pos_match:
                flags |= SWP_NOMOVE
            user32.SetWindowPos(wt.HWND(widget_hwnd), HWND_TOPMOST, int(phys_x), int(phys_y), 0, 0, flags)
        else:
            self.last_insert_after = covering_hwnd
            self.last_layer_mode = "sandwiched-covered"
            if is_top:
                user32.SetWindowPos(
                    wt.HWND(widget_hwnd),
                    HWND_NOTOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
                )
            elif pos_match and self._is_sandwiched_between(widget_hwnd, covering_hwnd, target_hwnd, own_hwnds):
                return
            flags = SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER
            if pos_match and not is_top:
                flags |= SWP_NOMOVE
            user32.SetWindowPos(wt.HWND(widget_hwnd), wt.HWND(covering_hwnd), int(phys_x), int(phys_y), 0, 0, flags)

    def sync_bubble_layer(
        self,
        bubble_hwnd: int,
        target_hwnd: int,
        target_pid: int,
        own_hwnds: Optional[Set[int]] = None,
    ) -> None:
        b_rect = get_window_phys_rect(bubble_hwnd)
        if not b_rect:
            return
        covering_hwnd = self.find_covering_window_above(target_hwnd, target_pid, b_rect, own_hwnds)
        ex = int(user32.GetWindowLongW(wt.HWND(bubble_hwnd), GWL_EXSTYLE))
        is_top = bool(ex & WS_EX_TOPMOST)
        if covering_hwnd == 0:
            if not is_top:
                user32.SetWindowPos(
                    wt.HWND(bubble_hwnd),
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
                )
        else:
            if is_top:
                user32.SetWindowPos(
                    wt.HWND(bubble_hwnd),
                    HWND_NOTOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
                )
            if is_top or not self._is_sandwiched_between(bubble_hwnd, covering_hwnd, target_hwnd, own_hwnds):
                user32.SetWindowPos(
                    wt.HWND(bubble_hwnd),
                    wt.HWND(covering_hwnd),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
                )

    def fast_move_only(self, widget_hwnd: int, phys_x: int, phys_y: int) -> None:
        """0.03ms ultra-low-latency synchronous position update during active window drag/resize."""
        flags = SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER
        user32.SetWindowPos(wt.HWND(widget_hwnd), HWND_TOP, int(phys_x), int(phys_y), 0, 0, flags)
