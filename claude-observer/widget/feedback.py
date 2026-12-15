"""Gemini's pointer sounds, played on independent Windows PCM voices."""
from __future__ import annotations

import ctypes
import functools
import json
from collections.abc import Callable
import math
import os
from pathlib import Path
import threading
import time
import wave
from array import array
from ctypes import wintypes as wt


class WaveFormat(ctypes.Structure):
    _pack_ = 2
    _fields_ = [('tag', wt.WORD), ('channels', wt.WORD), ('rate', wt.DWORD),
                ('bytes_per_sec', wt.DWORD), ('align', wt.WORD), ('bits', wt.WORD), ('extra', wt.WORD)]


class WaveHeader(ctypes.Structure):
    _fields_ = [('data', ctypes.c_void_p), ('length', wt.DWORD), ('recorded', wt.DWORD),
                ('user', ctypes.c_size_t), ('flags', wt.DWORD), ('loops', wt.DWORD),
                ('next', ctypes.c_void_p), ('reserved', ctypes.c_size_t)]


_mm = ctypes.WinDLL('winmm')
_kernel = ctypes.WinDLL('kernel32', use_last_error=True)
_kernel.CreateEventW.argtypes = [ctypes.c_void_p, wt.BOOL, wt.BOOL, wt.LPCWSTR]
_kernel.CreateEventW.restype = wt.HANDLE
_kernel.WaitForSingleObject.argtypes = [wt.HANDLE, wt.DWORD]
_kernel.CloseHandle.argtypes = [wt.HANDLE]
_mm.waveOutOpen.argtypes = [ctypes.POINTER(wt.HANDLE), wt.UINT, ctypes.POINTER(WaveFormat),
                            ctypes.c_size_t, ctypes.c_size_t, wt.DWORD]
for _name in ('waveOutPrepareHeader', 'waveOutWrite', 'waveOutUnprepareHeader'):
    getattr(_mm, _name).argtypes = [wt.HANDLE, ctypes.POINTER(WaveHeader), wt.UINT]
_mm.waveOutReset.argtypes = _mm.waveOutClose.argtypes = [wt.HANDLE]


@functools.lru_cache(maxsize=12)
def pcm(path: Path, mtime_ns: int, gain: float):
    """Never change the device's volume. Only the sample submitted by this voice is scaled."""
    with wave.open(str(path), 'rb') as wav:
        channels, rate = wav.getnchannels(), wav.getframerate()
        if wav.getsampwidth() != 2 or channels not in (1, 2) or wav.getcomptype() != 'NONE':
            raise ValueError('expected PCM16')
        data = wav.readframes(wav.getnframes())
    if gain != 1:
        data = array('h', (round(v * gain) for v in array('h', data))).tobytes()
    return data, channels, rate


class WaveDevice:
    """One independent WinMM voice. Reuse an open handle to avoid a cold open on each tap."""
    def __init__(self, channels, rate):
        self.handle = wt.HANDLE()
        self.event = _kernel.CreateEventW(None, False, False, None)
        if not self.event:
            raise OSError("waveOut event")
        fmt = WaveFormat(1, channels, rate, rate*channels*2, channels*2, 16, 0)
        if _mm.waveOutOpen(ctypes.byref(self.handle), 0xffffffff, ctypes.byref(fmt), self.event, 0, 0x50000):
            _kernel.CloseHandle(self.event)
            raise OSError("waveOutOpen")

    def close(self):
        _mm.waveOutClose(self.handle)
        _kernel.CloseHandle(self.event)

    def submit(self, data: bytes, stop: threading.Event, start_at: float,
               valid: Callable[[],bool] | None = None, started: Callable[[],None] | None = None) -> bool:
        header = WaveHeader()
        header.data = ctypes.cast(ctypes.c_char_p(data), ctypes.c_void_p)
        header.length = len(data)
        size = ctypes.sizeof(header)
        if _mm.waveOutPrepareHeader(self.handle, ctypes.byref(header), size):
            return False
        try:
            if stop.wait(max(0, start_at-time.monotonic())) or (valid and not valid()):
                return False
            if _mm.waveOutWrite(self.handle, ctypes.byref(header), size):
                return False
            if started:
                started()
            # Open and completion can signal the same event. WHDR_DONE is authoritative.
            while not header.flags & 1:
                if stop.is_set():
                    _mm.waveOutReset(self.handle)
                    break
                _kernel.WaitForSingleObject(self.event, 25)
            return bool(header.flags & 1) and not stop.is_set()
        finally:
            _mm.waveOutUnprepareHeader(self.handle, ctypes.byref(header), size)


class WaveVoices:
    def __init__(self):
        self._stop = threading.Event()
        self._slots = threading.BoundedSemaphore(20)
        self._lock = threading.Lock()
        self._warm = []
        self._enabled = False

    def warm(self):
        with self._lock:
            if self._enabled:
                return
            self._enabled = True
            generation = self._stop
        def prepare():
            for _ in range(4):
                if generation.is_set():
                    break
                try:
                    voice = WaveDevice(1, 44100)
                except OSError:
                    break
                self._put_back(voice, generation, True)
        threading.Thread(target=prepare, daemon=True).start()

    def _put_back(self, voice, generation, reusable):
        with self._lock:
            if self._enabled and self._stop is generation and reusable and len(self._warm) < 4:
                self._warm.append(voice)
                return
        voice.close()

    def play(self, path: Path, gain: float, delay: float = 0, *, valid=None, started=None) -> None:
        if gain <= .001 or not self._slots.acquire(blocking=False):
            return
        at = time.monotonic() + delay
        generation = self._stop
        def worker():
            voice = None
            from_warm = False
            reusable = False
            did_start = False
            def on_started():
                nonlocal did_start
                did_start = True
                if started:
                    started()
            try:
                data, channels, rate = pcm(path, path.stat().st_mtime_ns, gain)
                reusable = (channels,rate) == (1,44100)
                with self._lock:
                    if generation.is_set():
                        return
                    if self._warm and reusable:
                        voice = self._warm.pop()
                        from_warm = True
                if voice is None:
                    voice = WaveDevice(channels,rate)
                usable = voice.submit(data,generation,at,valid,on_started)
                if not usable and from_warm and not did_start and not generation.is_set() and (not valid or valid()):
                    voice.close()
                    voice = None
                    from_warm = False
                    voice = WaveDevice(channels,rate)
                    usable = voice.submit(data,generation,at,valid,on_started)
                # An idle clean handle can also be reused after cancelling before submission.
                reusable = reusable and (usable or generation.is_set() or (valid and not valid()))
            except (OSError, ValueError, wave.Error, EOFError):
                reusable = False
            finally:
                if voice is not None:
                    self._put_back(voice,generation,reusable)
                self._slots.release()
        threading.Thread(target=worker, daemon=True).start()

    def silence(self):
        with self._lock:
            self._enabled = False
            self._stop.set()
            self._stop = threading.Event()
            idle, self._warm = self._warm,[]
        if idle:
            def close_idle():
                for voice in idle:
                    voice.close()
            threading.Thread(target=close_idle,daemon=True).start()


def gemini_prefs_path() -> Path:
    config = Path(os.environ.get('ANTIGRAVITY_CONFIG_DIR') or Path.home() / '.gemini' / 'config')
    sidecar = config / 'plugins' / 'jimi-observer-sidecar' / 'hud_prefs.json'
    if sidecar.is_file():
        return sidecar
    legacy = config / 'plugins' / 'gemini-neko-cockpit' / 'hud_prefs.json'
    return legacy if legacy.is_file() else sidecar


class Feedback:
    def __init__(self, assets, prefs, *, shared, voices=None, clock=time.monotonic):
        self.assets = Path(assets)
        self.prefs = prefs
        self.shared = shared
        self.voices = voices or WaveVoices()
        self.clock = clock
        self.last_press = None
        self._generation = 0
        self._audio_state = None
        self._stamp = None
        self._gem = {}

    def gemini(self):
        path = gemini_prefs_path()
        try:
            stamp = path.stat().st_mtime_ns
            if stamp != self._stamp:
                loaded = json.loads(path.read_text(encoding='utf-8-sig'))
                if isinstance(loaded, dict):
                    self._gem, self._stamp = loaded, stamp
        except FileNotFoundError:
            self._gem, self._stamp = {}, None
        except (OSError, ValueError):
            pass
        return self._gem

    def gain(self):
        g = self.gemini()
        if self.prefs.get('soundEnabled') is False or g.get('soundEnabled') is False:
            return 0.0
        raw = g.get('volume', .78) if self.shared else self.prefs.get('soundVolume', .78)
        return min(1.0, max(0.0, raw)) if isinstance(raw, (int, float)) and math.isfinite(raw) else .78

    def selection(self):
        if self.shared:
            name = self.gemini().get('soundSet', 'boing')
            return name if name in ('boing', 'nya', 'duck') else 'boing'
        name = self.prefs.get('pokeSound', 'boing')
        return name if name in ('boing', 'nya', 'duck', 'combo_chime') else 'boing'

    def cancel_tap(self):
        self._generation += 1
        self.last_press = None

    def suspend(self):
        self.cancel_tap()
        self.voices.silence()
        self._audio_state = None

    def sync_audio(self):
        state = (self.gain(), self.selection())
        if state != self._audio_state:
            if self._audio_state is not None:
                self.cancel_tap()
                self.voices.silence()
            if state[0] > .001:
                self.voices.warm()
            self._audio_state = state

    def sound_dir(self) -> Path:
        if (self.assets / 'boing_press.wav').is_file():
            return self.assets
        try:
            local = os.environ.get('LOCALAPPDATA') or str(Path.home() / 'AppData' / 'Local')
            hub = Path(os.environ.get('JIMI_OBSERVER_HOME') or Path(local) / 'JimiObserver')
            active = json.loads((hub / 'active.json').read_text(encoding='utf-8-sig'))
            rel = active.get('release') if isinstance(active, dict) else None
            if isinstance(rel, str) and rel:
                cand = hub / 'releases' / rel / 'claude' / 'assets' / 'sounds'
                if (cand / 'boing_press.wav').is_file():
                    return cand
        except (OSError, ValueError):
            pass
        return self.assets

    def press(self):
        self.sync_audio()
        self.cancel_tap()
        generation = self._generation
        name = self.selection()
        gain = self.gain()
        if name not in ('boing','nya','duck') or gain <= .001:
            return
        assets = self.sound_dir()
        duration = {'boing':2557, 'nya':2425, 'duck':3616}[name] / 44100
        press = [self.clock(), duration, False]
        self.last_press = press
        def started():
            press[0] = self.clock()
        self.voices.play(assets / (name + '_press.wav'), gain,
                         valid=lambda: generation == self._generation and not press[2], started=started)

    def release(self, combo=False, preview=None):
        self.sync_audio()
        generation = self._generation
        pressed, self.last_press = self.last_press, None
        name, gain = preview or self.selection(), self.gain()
        if gain <= .001:
            return
        assets = self.sound_dir()
        delay = 0
        if combo or name == 'combo_chime':
            path = assets / 'combo_chime.wav'
            delay = .02 if combo else 0
        else:
            path = assets / (name + '_release.wav')
            if pressed:
                delay = max(0.0, pressed[0] + pressed[1] - self.clock() - .028)
        def started():
            if pressed:
                pressed[2] = True
        self.voices.play(path, gain, delay, valid=lambda: generation == self._generation, started=started)

    def event(self, name):
        self.sync_audio()
        prefs = self.gemini()
        gain = self.gain()
        if name == 'review_alert' and prefs.get('reviewAlertSound') is False:
            return
        if name == 'completion' and self.shared and not prefs.get('completionSound'):
            return
        if gain > .001:
            assets = self.sound_dir()
            self.voices.play(assets / ('review_alert.wav' if name == 'review_alert' else 'combo_chime.wav'), gain)
