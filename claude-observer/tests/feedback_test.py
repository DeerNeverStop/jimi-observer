"""Gemini PCM routing and mixed Windows voices, without changing system or personal prefs."""
import hashlib
from array import array
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
import wave

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"widget"))
from feedback import Feedback, gemini_prefs_path, pcm


class FeedbackTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.enterContext(patch.dict(os.environ,ANTIGRAVITY_CONFIG_DIR=self.temp.name))
        self.assets = Path(__file__).resolve().parents[1]/"assets"/"sounds"
        self.voices = Mock()
        self.seconds = 10.
        self.local = {}
        self.f = Feedback(self.assets,self.local,shared=True,voices=self.voices,clock=lambda:self.seconds)

    def settings(self,**prefs):
        path = gemini_prefs_path()
        path.parent.mkdir(parents=True,exist_ok=True)
        path.write_text(json.dumps(prefs),encoding="utf-8")
        self.seconds += .01
        os.utime(path,(self.seconds,self.seconds))

    def test_binary_identity_and_sample_gain(self):
        src = self.assets.parents[2]/"gemini-observer"/"assets"/"sounds"
        names = [s+"_"+k for s in ("nya","boing","duck") for k in ("press","release")] + ["combo_chime","review_alert"]
        for name in names:
            wav = self.assets/(name+".wav")
            if src.is_dir():
                self.assertEqual(hashlib.sha256(wav.read_bytes()).digest(),hashlib.sha256((src/wav.name).read_bytes()).digest())
            with wave.open(str(wav),"rb") as f:
                sample = array("h",f.readframes(f.getnframes()))
            muted, channels, rate = pcm(wav,wav.stat().st_mtime_ns,.78)
            self.assertEqual(array("h",muted),array("h",(round(s*.78) for s in sample)))
            self.assertEqual((channels,rate),(1,44100))

    def test_overlap_delay_mute_and_events(self):
        for selection, duration in (("boing",2557),("nya",2425),("duck",3616)):
            self.settings(soundSet=selection,volume=.35)
            self.f.press()
            self.assertEqual(self.voices.play.call_args.args,(self.assets/(selection+"_press.wav"),.35))
            press_callbacks = self.voices.play.call_args.kwargs
            self.assertTrue(press_callbacks["valid"]())
            self.seconds += .004
            self.f.release()
            release = self.voices.play.call_args
            self.assertEqual(release.args[:2],(self.assets/(selection+"_release.wav"),.35))
            self.assertAlmostEqual(release.args[2],duration/44100-.004-.028)
            release.kwargs["started"]()
            self.assertFalse(press_callbacks["valid"]())
            self.f.cancel_tap()
            self.assertFalse(release.kwargs["valid"]())
        self.f.press()
        self.f.release(combo=True)
        self.assertEqual(self.voices.play.call_args.args,(self.assets/"combo_chime.wav",.35,.02))
        self.voices.play.reset_mock()
        self.f.event("completion")
        self.voices.play.assert_not_called()
        self.f.event("review_alert")
        self.assertEqual(self.voices.play.call_args.args,(self.assets/"review_alert.wav",.35))
        self.settings(completionSound=True,reviewAlertSound=False,volume=.6)
        self.f.event("completion")
        self.assertEqual(self.voices.play.call_args.args,(self.assets/"combo_chime.wav",.6))
        self.voices.play.reset_mock()
        self.f.event("review_alert")
        self.settings(soundEnabled=False)
        self.f.press()
        self.f.release()
        self.f.event("completion")
        self.voices.play.assert_not_called()
        self.local["soundEnabled"] = False
        self.settings(soundEnabled=True)
        self.f.press()
        self.voices.play.assert_not_called()
        self.local["soundEnabled"] = True
        self.settings(soundEnabled=True,volume=0)
        self.f.press()
        self.f.release()
        self.voices.play.assert_not_called()
        self.assertEqual(gemini_prefs_path().relative_to(self.temp.name).as_posix(),
                         "plugins/jimi-observer-sidecar/hud_prefs.json")
        self.settings(soundSet="custom",customAudioPath=str(self.assets/"duck_release.wav"))
        self.f.press()
        self.assertEqual(self.voices.play.call_args.args[0],self.assets/"boing_press.wav")
        self.f.release()
        self.assertEqual(self.voices.play.call_args.args[0],self.assets/"boing_release.wav")
        self.f.shared = False
        self.local.update(pokeSound="combo_chime",soundVolume=.3)
        self.f.release()
        self.assertEqual(self.voices.play.call_args.args,(self.assets/"combo_chime.wav",.3,0))

    def test_legacy_prefs_fallback_and_pruned_assets_recovery(self):
        legacy = Path(self.temp.name) / "plugins" / "gemini-neko-cockpit" / "hud_prefs.json"
        legacy.parent.mkdir(parents=True, exist_ok=True)
        legacy.write_text(json.dumps({"soundSet": "nya", "volume": 0.5}), encoding="utf-8")
        self.assertEqual(gemini_prefs_path(), legacy)

        hub = Path(self.temp.name) / "JimiObserver"
        active_sounds = hub / "releases" / "1.5.0-test" / "claude" / "assets" / "sounds"
        active_sounds.mkdir(parents=True, exist_ok=True)
        for wav in ("boing_press.wav", "nya_press.wav", "nya_release.wav"):
            (active_sounds / wav).write_bytes((self.assets / wav).read_bytes())
        (hub / "active.json").write_text(json.dumps({"release": "1.5.0-test"}), encoding="utf-8")

        pruned_dir = Path(self.temp.name) / "pruned_sounds"
        with patch.dict(os.environ, JIMI_OBSERVER_HOME=str(hub)):
            fb = Feedback(pruned_dir, {}, shared=True, voices=self.voices, clock=lambda: self.seconds)
            fb.press()
            self.assertEqual(self.voices.play.call_args.args, (active_sounds / "nya_press.wav", 0.5))
