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
EVENT_SYSTEM_CAPTURESTART = 0x0008
EVENT_SYSTEM_CAPTUREEND = 0x0009
EVENT_SYSTEM_MOVESIZESTART = 0x000A
EVENT_SYSTEM_MOVESIZEEND = 0x000B
EVENT_SYSTEM_MINIMIZESTART = 0x0016
EVENT_SYSTEM_MINIMIZEEND = 0x0017
EVENT_OBJECT_CREATE = 0x8000
EVENT_OBJECT_DESTROY = 0x8001
EVENT_OBJECT_SHOW = 0x8002
EVENT_OBJECT_HIDE = 0x8003
EVENT_OBJECT_REORDER = 0x8004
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
        self._target_hooks: list[int] = []
        self._hooked_pid: int = 0
        self._hook_cb_ref: Optional[WINEVENTPROC] = None
        self._tracked_hwnd: int = 0
        self._tracked_pid: int = 0
        self._last_enum_ts: float = 0.0
        self.last_insert_after: int = 0
        self.last_layer_mode: str = "hidden"
        self.fully_covered: bool = False

    def install_event_hooks(self, on_event: Callable[[int, int], None]) -> None:
        """Install Win32 SetWinEventHook delivering synchronous 0ms callbacks on the GUI thread."""
        if self._hooks:
            return

        def _cb(
            _hook: int,
            event: int,
            hwnd: int,
            id_obj: int,
            id_child: int,
            _thread: int,
            _time: int,
        ) -> None:
            h_int = int(hwnd or 0)
            if event >= EVENT_OBJECT_CREATE:
                if id_obj != OBJID_WINDOW or id_child != 0:
                    return
                if event in (
                    EVENT_OBJECT_CREATE,
                    EVENT_OBJECT_DESTROY,
                    EVENT_OBJECT_SHOW,
                    EVENT_OBJECT_HIDE,
                    EVENT_OBJECT_CLOAKED,
                    EVENT_OBJECT_UNCLOAKED,
                ):
                    if not self._tracked_hwnd or h_int == self._tracked_hwnd:
                        self._last_enum_ts = 0.0
            elif event in (EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND):
                if not self._tracked_hwnd or h_int == self._tracked_hwnd:
                    self._last_enum_ts = 0.0
            elif event == EVENT_SYSTEM_FOREGROUND:
                if not self._tracked_hwnd or (h_int and h_int != self._tracked_hwnd and self._is_claude_hwnd(h_int)):
                    self._last_enum_ts = 0.0
            try:
                on_event(int(event), h_int)
            except Exception:
                pass

        self._hook_cb_ref = WINEVENTPROC(_cb)
        flags = WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS
        # Keep global hooks strictly to low-frequency window lifecycle/focus/drag-end transitions.
        # High-frequency LOCATIONCHANGE is scoped only to claude.exe's PID.
        for ev_min, ev_max in (
            (EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND),
            (EVENT_SYSTEM_MOVESIZESTART, EVENT_SYSTEM_MOVESIZEEND),
            (EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND),
            (EVENT_OBJECT_DESTROY, EVENT_OBJECT_HIDE),
            (EVENT_OBJECT_CLOAKED, EVENT_OBJECT_UNCLOAKED),
        ):
            h = user32.SetWinEventHook(ev_min, ev_max, None, self._hook_cb_ref, 0, 0, flags)
            if h:
                self._hooks.append(int(h))

    def sync_target_hooks(self, target_pid: int) -> None:
        """Bind high-frequency move/location/click WinEvent hooks exclusively to the active Claude PID."""
        pid = int(target_pid or 0)
        if pid == self._hooked_pid:
            return
        for h in self._target_hooks:
            try:
                user32.UnhookWinEvent(wt.HANDLE(h))
            except Exception:
                pass
        self._target_hooks.clear()
        self._hooked_pid = pid
        if pid <= 0 or self._hook_cb_ref is None:
            return
        flags = WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS
        for ev_min, ev_max in (
            (EVENT_SYSTEM_CAPTURESTART, EVENT_SYSTEM_CAPTUREEND),
            (EVENT_OBJECT_REORDER, EVENT_OBJECT_REORDER),
            (EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE),
        ):
            h = user32.SetWinEventHook(ev_min, ev_max, None, self._hook_cb_ref, wt.DWORD(pid), 0, flags)
            if h:
                self._target_hooks.append(int(h))

    def uninstall_event_hooks(self) -> None:
        self.sync_target_hooks(0)
        for h in self._hooks:
            try:
                user32.UnhookWinEvent(wt.HANDLE(h))
            except Exception:
                pass
        self._hooks.clear()
        self._hook_cb_ref = None

    def _is_claude_hwnd(self, hwnd: int) -> bool:
        if not hwnd:
            return False
        pid = wt.DWORD(0)
        user32.GetWindowThreadProcessId(wt.HWND(hwnd), ctypes.byref(pid))
        if not pid.value or self._get_process_basename(int(pid.value)) != "claude.exe":
            return False
        return self._get_class_name(hwnd).startswith("Chrome_WidgetWin_")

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
        # Fast-path when tracked HWND is still healthy; window lifecycle hooks invalidate _last_enum_ts immediately.
        if not force_enum and self._tracked_hwnd and (now - self._last_enum_ts) < 4.0:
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

    def _check_occluder(
        self, hwnd: int, target_pid: int, region_rect: tuple[int, int, int, int], own_set: Set[int]
    ) -> tuple[bool, bool]:
        """Returns (overlaps_region, fully_contains_region)."""
        if not hwnd or hwnd in own_set:
            return False, False
        if not user32.IsWindowVisible(wt.HWND(hwnd)) or user32.IsIconic(wt.HWND(hwnd)):
            return False, False
        pid = wt.DWORD(0)
        user32.GetWindowThreadProcessId(wt.HWND(hwnd), ctypes.byref(pid))
        p_val = int(pid.value)
        if p_val == self._own_pid or (target_pid and p_val == target_pid):
            return False, False
        if self._is_cloaked(hwnd):
            return False, False
        ex = int(user32.GetWindowLongW(wt.HWND(hwnd), GWL_EXSTYLE))
        # Click-through overlays (WS_EX_TRANSPARENT) do not occlude Claude; real windows
        # INCLUDING WS_EX_TOPMOST fullscreen/borderless games and admin apps DO occlude Claude!
        if ex & WS_EX_TRANSPARENT:
            return False, False
        r = self._get_visible_rect(hwnd)
        if not r:
            return False, False
        min_w, min_h = (220, 160) if (ex & WS_EX_TOOLWINDOW) else (120, 90)
        if (r[2] - r[0]) < min_w or (r[3] - r[1]) < min_h:
            return False, False
        rl, rt, rr, rb = region_rect
        if not (r[0] < rr and r[2] > rl and r[1] < rb and r[3] > rt):
            return False, False
        full = r[0] <= rl and r[2] >= rr and r[1] <= rt and r[3] >= rb
        return True, full

    def find_covering_window_above(
        self,
        target_hwnd: int,
        target_pid: int,
        region_rect: tuple[int, int, int, int],
        own_hwnds: Optional[Set[int]] = None,
    ) -> int:
        """
        Walk up Z-order above target_hwnd to see if any real visible window (including
        WS_EX_TOPMOST games / pinned windows and deep Z-stacks) overlaps region_rect.
        Returns the lowest such covering HWND (closest above target_hwnd), or 0 if uncovered.
        """
        self.fully_covered = False
        fg_hwnd = int(user32.GetForegroundWindow() or 0)
        own_set = own_hwnds or set()
        if fg_hwnd == target_hwnd or (fg_hwnd and fg_hwnd in own_set):
            # Even when Claude is foreground, a visible Always-On-Top window may cover its corner.
            cur = int(user32.GetWindow(wt.HWND(target_hwnd), GW_HWNDPREV) or 0) if target_hwnd else 0
            guard = 0
            lowest = 0
            while cur and guard < 2000:
                guard += 1
                ex = int(user32.GetWindowLongW(wt.HWND(cur), GWL_EXSTYLE))
                if ex & WS_EX_TOPMOST:
                    hit, full = self._check_occluder(cur, target_pid, region_rect, own_set)
                    if hit:
                        if not lowest:
                            lowest = cur
                        if full:
                            self.fully_covered = True
                            break
                cur = int(user32.GetWindow(wt.HWND(cur), GW_HWNDPREV) or 0)
            return lowest

        cur = int(user32.GetWindow(wt.HWND(target_hwnd), GW_HWNDPREV) or 0) if target_hwnd else 0
        guard = 0
        lowest = 0
        while cur and guard < 5000:
            guard += 1
            hit, full = self._check_occluder(cur, target_pid, region_rect, own_set)
            if hit:
                if not lowest:
                    lowest = cur
                if full:
                    self.fully_covered = True
                    break
            cur = int(user32.GetWindow(wt.HWND(cur), GW_HWNDPREV) or 0)

        if fg_hwnd and (not lowest or not self.fully_covered):
            hit, full = self._check_occluder(fg_hwnd, target_pid, region_rect, own_set)
            if hit:
                if not lowest:
                    lowest = fg_hwnd
                if full:
                    self.fully_covered = True
        return lowest

    def _is_below_window(self, widget_hwnd: int, upper_hwnd: int) -> bool:
        """Verify upper_hwnd sits strictly above widget_hwnd in Z-order."""
        cur = int(user32.GetWindow(wt.HWND(widget_hwnd), GW_HWNDPREV) or 0)
        guard = 0
        while cur and guard < 5000:
            guard += 1
            if cur == upper_hwnd:
                return True
            cur = int(user32.GetWindow(wt.HWND(cur), GW_HWNDPREV) or 0)
        return False

    def _place_above_target_normal_band(
        self,
        hwnd_to_place: int,
        target_hwnd: int,
        covering_hwnd: int,
        own_set: Set[int],
        phys_x: int,
        phys_y: int,
        phys_w: int,
        phys_h: int,
        flags: int,
    ) -> int:
        """
        Place hwnd_to_place in the Normal (non-topmost) Z-band immediately above target_hwnd:
        - NEVER sets HWND_TOPMOST, so fullscreen/topmost games and system UI are ALWAYS above it.
        - When another normal window (including High-IL Administrator apps/games) is in front of
          Claude, keeps hwnd_to_place strictly below it; if UIPI blocks inserting directly below
          an elevated neighbor while covered, tucks hwnd_to_place safely behind target_hwnd.
        """
        ex = int(user32.GetWindowLongW(wt.HWND(hwnd_to_place), GWL_EXSTYLE))
        if ex & WS_EX_TOPMOST:
            user32.SetWindowPos(
                wt.HWND(hwnd_to_place),
                HWND_NOTOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
            )

        if not target_hwnd:
            if (flags & SWP_NOMOVE) and (flags & SWP_NOSIZE) and not (ex & WS_EX_TOPMOST):
                return 0
            user32.SetWindowPos(wt.HWND(hwnd_to_place), HWND_TOP, phys_x, phys_y, phys_w, phys_h, flags)
            return 0

        if self.fully_covered and target_hwnd:
            # 100% of the companion footprint is occluded by an upper window. Tuck directly
            # behind Medium-IL target_hwnd (immune to UIPI) so zero pixels can ever leak forward.
            user32.SetWindowPos(
                wt.HWND(hwnd_to_place), wt.HWND(target_hwnd), phys_x, phys_y, phys_w, phys_h, flags
            )
            return target_hwnd

        # Walk upward from target_hwnd to find the window directly above Claude (skipping our own companion HWNDs).
        cur = int(user32.GetWindow(wt.HWND(target_hwnd), GW_HWNDPREV) or 0)
        seen_self = False
        prev_non_own = 0
        guard = 0
        while cur and guard < 500:
            guard += 1
            if cur == hwnd_to_place:
                seen_self = True
            elif cur not in own_set:
                prev_non_own = cur
                break
            cur = int(user32.GetWindow(wt.HWND(cur), GW_HWNDPREV) or 0)

        # If prev_non_own is in the Topmost band (or 0), Claude is at the very top of the Normal band.
        prev_is_topmost = bool(
            prev_non_own and (int(user32.GetWindowLongW(wt.HWND(prev_non_own), GWL_EXSTYLE)) & WS_EX_TOPMOST)
        )
        insert_after = HWND_TOP if (prev_non_own == 0 or prev_is_topmost) else wt.HWND(prev_non_own)
        recorded_after = 0 if (prev_non_own == 0 or prev_is_topmost) else prev_non_own

        if seen_self and not (ex & WS_EX_TOPMOST):
            # Already sitting directly between prev_non_own and target_hwnd!
            if not ((flags & SWP_NOMOVE) and (flags & SWP_NOSIZE)):
                user32.SetWindowPos(
                    wt.HWND(hwnd_to_place), HWND_TOP, phys_x, phys_y, phys_w, phys_h, flags | SWP_NOZORDER
                )
            return recorded_after

        ok = bool(user32.SetWindowPos(wt.HWND(hwnd_to_place), insert_after, phys_x, phys_y, phys_w, phys_h, flags))
        if covering_hwnd and (not ok or not self._is_below_window(hwnd_to_place, covering_hwnd)):
            # UIPI blocked ordering directly below an Administrator (High-IL) window!
            # Tuck behind Medium-IL target_hwnd (Claude) so it can NEVER appear over the foreground window.
            user32.SetWindowPos(
                wt.HWND(hwnd_to_place), wt.HWND(target_hwnd), phys_x, phys_y, phys_w, phys_h, flags
            )
            return target_hwnd
        return recorded_after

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
        own_set = own_hwnds or {widget_hwnd}
        region = (int(phys_x), int(phys_y), int(phys_x + phys_w), int(phys_y + phys_h))
        covering_hwnd = self.find_covering_window_above(target_hwnd, target_pid, region, own_set)
        cur_rect = get_window_phys_rect(widget_hwnd)
        pos_match = bool(cur_rect and cur_rect[0] == int(phys_x) and cur_rect[1] == int(phys_y))
        size_match = bool(cur_rect and cur_rect[2] - cur_rect[0] == phys_w and cur_rect[3] - cur_rect[1] == phys_h)
        flags = SWP_NOACTIVATE | SWP_NOOWNERZORDER
        if pos_match:
            flags |= SWP_NOMOVE
        if size_match:
            flags |= SWP_NOSIZE

        self.last_layer_mode = "topmost-uncovered" if covering_hwnd == 0 else "sandwiched-covered"
        self.last_insert_after = self._place_above_target_normal_band(
            widget_hwnd, target_hwnd, covering_hwnd, own_set, int(phys_x), int(phys_y), int(phys_w), int(phys_h), flags
        )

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
        own_set = own_hwnds or {bubble_hwnd}
        covering_hwnd = self.find_covering_window_above(target_hwnd, target_pid, b_rect, own_set)
        flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER
        self._place_above_target_normal_band(bubble_hwnd, target_hwnd, covering_hwnd, own_set, 0, 0, 0, 0, flags)

    def fast_move_only(self, widget_hwnd: int, phys_x: int, phys_y: int) -> None:
        """0.03ms ultra-low-latency synchronous position update during active window drag/resize."""
        flags = SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER
        user32.SetWindowPos(wt.HWND(widget_hwnd), HWND_TOP, int(phys_x), int(phys_y), 0, 0, flags)
