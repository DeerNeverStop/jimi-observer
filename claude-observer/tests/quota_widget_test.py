"""Real Qt mouse events and bubbles with an isolated Claude host and quota feed."""
import os
import json
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "widget"))
from PySide6 import QtCore, QtGui, QtTest, QtWidgets
import claude_widget as cw


class QuotaWidgetTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = QtWidgets.QApplication.instance() or QtWidgets.QApplication([])
        cls.app.setQuitOnLastWindowClosed(False)
        if not QtGui.QFontDatabase.families():
            fonts = Path(os.environ["WINDIR"]) / "Fonts"
            for name in ("segoeui.ttf","segoeuib.ttf","seguisym.ttf","msyh.ttc","msyhbd.ttc"):
                QtGui.QFontDatabase.addApplicationFont(str(fonts / name))

    def setUp(self):
        self.tracker = Mock()
        self.tracker.find_claude_window.return_value = None
        bridge = Mock()
        bridge.get_json.return_value = {"ok": True, "prefs": {"soundEnabled": False, "customQuotes": ["私人判词"]}}
        for target, replacement in (
            ("motion_enabled", lambda: True),
            ("Win32ClaudeTracker", lambda: self.tracker),
            ("apply_no_activate_style", lambda hwnd: None),
            ("get_window_dpr", lambda hwnd: 1),
            ("get_window_phys_rect", lambda hwnd: None),
        ):
            self.enterContext(patch.object(cw, target, replacement))
        self.enterContext(patch.object(cw.ClaudeMascotWidget, "_write_diag"))
        self.enterContext(patch.object(cw.ClaudeMascotWidget, "_trigger_async_poll"))
        self.w = cw.ClaudeMascotWidget(bridge)
        self.w._poll_timer.stop()
        self.expected = cw.Dialogue()
        self.addCleanup(self.expected.close)
        self.calls = self.enterContext(patch.object(self.w.bubble, "show_bubble", wraps=self.w.bubble.show_bubble))
        self.host = SimpleNamespace(hwnd=10, pid=20, right=650, bottom=500)

    def tearDown(self):
        for timer in (self.w._anim_timer, self.w._track_timer):
            timer.stop()
        self.w.bubble.close()
        self.w.detail_card.close()
        self.w.close()
        self.w.dialogue.close()
        # Destroy each test's windows now; leaving dozens for interpreter shutdown can crash PySide6 on exit.
        for window in (self.w.bubble, self.w.detail_card, self.w):
            window.deleteLater()
        QtCore.QCoreApplication.sendPostedEvents(None, QtCore.QEvent.Type.DeferredDelete)

    def host_visible(self, visible):
        self.tracker.find_claude_window.return_value = self.host if visible else None
        self.w._tick_window_follow()
        self.app.processEvents()

    def status(self, fh=None, week=None, alerts=None, context=0, conv_id=None, thinking=False):
        now = int(time.time() * 1000)
        quota = {}
        for window, pct in (("fiveHour", fh), ("weekly", week)):
            quota.update({window + "RemainingPct": pct, window + "SampleAt": now - 1000,
                          window + "ValidUntilMs": now + 60000})
        self.w.status_fetched.emit({"ok": True, "quota": quota, "activeConv": {"contextPct": context, "id": conv_id},
                                    "isThinking": thinking, "waitingAlerts": alerts or []})

    def click(self, target):
        QtTest.QTest.mouseClick(target, QtCore.Qt.MouseButton.LeftButton)
        self.app.processEvents()

    def body(self):
        self.assertTrue(self.w.bubble.isVisible())
        return self.w.bubble.body

    def check_scene(self, event):
        lines = self.expected.next(event)
        self.assertEqual(self.w._ambient_scene, event)
        self.assertEqual(self.body(), lines[0])
        return lines

    def test_rage_requires_a_continuously_watched_turn_and_yields_to_review(self):
        with tempfile.NamedTemporaryFile() as temporary:
            marker = Path(temporary.name)
        self.addCleanup(marker.unlink, missing_ok=True)
        self.w._rage_marker = marker
        self.enterContext(patch.object(cw, "rage_mode_file", return_value=marker))
        self.host.is_foreground = True
        self.host_visible(True)
        self.w._track_timer.stop()
        self.w._anim_timer.stop()
        poll = {"ok": True, "activeConv": {"id": "a"}, "isThinking": True, "watchedTurnId": "a/1"}
        def observe(start, end):
            for sec in range(start, end + 1):
                with patch.object(cw.time, "monotonic", return_value=sec):
                    self.w._on_status_received(poll)

        observe(0, 24)
        self.assertNotEqual(self.w._ambient_scene, "rage")
        settings = cw.SettingsDialog(self.w.prefs, self.w._dark)
        self.addCleanup(settings.deleteLater)
        self.assertFalse(settings.chk_rage.isChecked())
        settings.chk_rage.setChecked(True)
        settings._on_save()
        self.assertTrue(marker.is_file())
        observe(25, 42)
        self.host.is_foreground = False
        self.w._tick_window_follow()
        self.host.is_foreground = True
        self.w._tick_window_follow()
        observe(43, 62)
        self.assertNotEqual(self.w._ambient_scene, "rage")
        observe(63, 63)
        first = self.body()
        self.assertEqual(first, self.expected.next("rage")[0])
        observe(64, 122)
        self.assertEqual(self.body(), first)
        observe(123, 123)
        self.assertEqual(self.body(), self.expected.next("rage")[0])
        poll["watchedTurnId"] = "a/2"
        observe(124, 143)
        self.assertFalse(self.w.bubble.isVisible())
        poll["waitingAlerts"] = [{"kind": "question", "label": "请回答"}]
        observe(144, 180)
        self.assertEqual(self.body(), "请回答")
        poll["waitingAlerts"] = []
        self.w.bubble.hide()
        observe(181, 201)
        self.assertEqual(self.body(), self.expected.next("rage")[0])
        settings = cw.SettingsDialog(self.w.prefs, self.w._dark)
        self.addCleanup(settings.deleteLater)
        self.assertTrue(settings.chk_rage.isChecked())
        settings.chk_rage.setChecked(False)
        settings._on_save()
        observe(202, 202)
        self.assertFalse(self.w.bubble.isVisible())
        marker.touch()
        observe(203, 220)
        self.w._on_status_received(None)
        observe(221, 239)
        self.assertFalse(self.w.bubble.isVisible())
        poll.update(watchedTurnId=None, isThinking=False)
        observe(240, 245)
        self.assertIsNone(self.w._rage_turn)

    def test_opening_quota_clicks_and_reentry(self):
        self.status(19.9, 70)
        self.assertFalse(self.w.bubble.isVisible())
        self.tracker.last_layer_mode = "sandwiched-covered"
        self.host_visible(True)
        self.assertFalse(self.w.bubble.isVisible())
        self.tracker.last_layer_mode = "topmost-uncovered"
        self.host_visible(True)
        self.check_scene("opening")
        self.assertEqual(self.w._effective_expr(), "dizzy")
        QtTest.QTest.qWait(2700)
        low = self.check_scene("quotaLow")
        self.assertEqual(self.w._effective_expr(), "dizzy")
        self.click(self.w.bubble)
        self.assertEqual(self.body(), low[1])
        self.status(19, 45)
        self.assertEqual(self.calls.call_count, 3)
        self.host_visible(False)
        self.host_visible(True)
        self.assertFalse(self.w.bubble.isVisible())
        self.status(2, 0)
        empty = self.check_scene("quotaEmpty")
        self.click(self.w)
        self.assertEqual(self.body(), empty[1])
        self.assertEqual(self.w._effective_expr(), "dead")
        self.status()
        self.assertFalse(self.w.bubble.isVisible())
        self.status(40, 0)
        self.assertFalse(self.w.bubble.isVisible())
        self.status(20, 60)
        with patch.object(cw.time, "localtime", return_value=SimpleNamespace(tm_hour=12)):
            self.assertFalse(self.w._is_overworked())
            self.status(20, 60, context=81)
            self.assertTrue(self.w._is_overworked())
        self.status(20, 0.01)
        low = self.check_scene("quotaLow")
        self.click(self.w)
        self.assertEqual(self.body(), low[1])
        self.click(self.w.bubble)
        self.assertEqual(self.body(), "私人判词")

    def test_approval_defers_opening_and_latest_band_while_collapsed(self):
        alert = {"convId": "a", "kind": "permission", "toolName": "test", "label": "操作待确认", "summary": "测试请求"}
        self.status(15, alerts=[alert])
        self.host_visible(True)
        self.assertEqual(self.body(), "操作待确认\n测试请求")
        self.click(self.w)
        self.status(0, alerts=[alert])
        self.assertEqual(self.calls.call_count, 1)
        self.assertEqual(self.w._effective_expr(), "strict")
        self.status(0)
        self.check_scene("opening")
        self.click(self.w)
        self.check_scene("quotaEmpty")
        self.w.collapse_to_corner_tab()
        self.status(15)
        self.assertFalse(self.w.bubble.isVisible())
        self.click(self.w)
        self.check_scene("quotaLow")
        self.status(10, alerts=[alert])
        self.assertEqual(self.body(), "操作待确认\n测试请求")
        self.assertIsNone(self.w.dialogue.take_reply())
        self.assertEqual(self.w._effective_expr(), "strict")

    def test_dock_matches_qt_raster_across_display_dpi_transitions(self):
        self.host_visible(True)
        for qt_dpr,target_dpr,old_w,old_h in ((1.,2.,280,300),(2.,1.,140,150),(1.5,1.5,140,150),(1.25,2.,175,149),(1.75,1.,140,150)):
            with patch.object(self.w,"devicePixelRatioF",return_value=qt_dpr), \
                    patch.object(cw,"get_window_phys_rect",return_value=(-60,19,-60+old_w,19+old_h)):
                x,y,w,h = self.w._compute_target_phys_pos(-123,486,target_dpr)
                self.assertEqual(QtCore.QSize(w,h),QtCore.QSize(140,150)*qt_dpr)
                self.assertEqual((x+w,y+h),(-123,486))

    def test_quota_pose_survives_gestures_but_not_expiry_or_conversation_change(self):
        self.enterContext(patch.object(cw.time,"localtime",return_value=SimpleNamespace(tm_hour=12)))
        self.w._opening_pending = False
        self.host_visible(True)
        for key in ("dizzy","dead"):
            self.assertTrue((cw.FRAMES_DIR / (key+".png")).is_file())
            self.assertFalse(self.w._frames[key].isNull())
            self.assertNotEqual(self.w._frames[key].toImage(),self.w._frames["tired"].toImage())
        self.assertNotEqual(self.w._frames["dizzy"].toImage(),self.w._frames["dead"].toImage())
        for fh, weekly, frame in ((19.99,40,"dizzy"), (83,0,"dead"), (.01,None,"dizzy")):
            self.status(fh, weekly, conv_id="A", thinking=True)
            self.assertEqual(self.w._effective_expr(),frame)
            self.w.dialogue.reset_taps()
            for _ in range(3):
                self.click(self.w)
                self.assertEqual(self.w._effective_expr(),frame)
            self.assertEqual(self.w._override_expr,"")
            self.w.bubble.hide()
            self.assertEqual(self.w._effective_expr(),frame)
        self.status(20,100,conv_id="A",thinking=True)
        self.assertEqual(self.w._effective_expr(),"think")
        self.status(30,0,conv_id="A",thinking=True)
        self.assertEqual(self.w._effective_expr(),"dead")
        self.w.status["quota"]["weeklyValidUntilMs"] = time.time()*1000-1
        self.w.status_fetched.emit({"ok":True,"unchanged":True})
        self.assertEqual(self.w._effective_expr(),"think")
        self.w._present_ambient()
        self.assertFalse(self.w.bubble.isVisible())
        self.status(19,40,conv_id="A")
        self.assertEqual(self.w._effective_expr(),"dizzy")
        self.assertTrue(self.w.bubble.isVisible())
        self.status(None,None,conv_id="B",context=90)
        self.assertEqual(self.w._effective_expr(),"tired")
        self.assertFalse(self.w.bubble.isVisible())
        self.assertIsNone(self.w.dialogue.take_reply())
        self.assertEqual(self.w._pending_quota_scene,"")
        self.status(20,60,conv_id="B")
        self.assertEqual(self.w._effective_expr(),"idle")
        self.status(0,10,conv_id="B",alerts=[{"convId":"B","kind":"permission"}])
        self.assertEqual(self.w._effective_expr(),"strict")
        self.status(0,10,conv_id="B")
        self.assertEqual(self.w._effective_expr(),"dead")
        self.status(False,None,conv_id="B")
        self.assertEqual(self.w._effective_expr(),"idle")

    def test_revival_requires_new_positive_samples_from_all_witnessed_exhausted_windows(self):
        now = int(time.time()*1000)
        latch = cw.QuotaRevival()
        def sample(pct, seq, generation):
            return pct,now-20000+seq,now+60000+generation
        z = sample(0,1,0)
        positive = sample(73,2,1)
        low = sample(12,2,1)
        def observe(fh=None, weekly=None, *, chat="A", source="first-profile", watching=True):
            quota = {"sourcePath":source}
            for window, value in (("fiveHour",fh),("weekly",weekly)):
                if value is not None:
                    for suffix,v in zip(("RemainingPct","SampleAt","ValidUntilMs"),value):
                        quota[window+suffix] = v
            msg={"activeConv":{"id":chat},"quota":quota}
            latch.observe(msg,watching)
            return msg
        observe(positive,low)
        self.assertFalse(latch.start())                             # Already positive at launch
        observe(z,z,chat="B",watching=False)
        observe(positive,low,chat="B")
        self.assertFalse(latch.start())                             # Never saw the exhausted sprite
        observe(z,z,chat="C")
        observe(positive,None,chat="C")
        self.assertFalse(latch.start())                             # One of two spent windows is missing
        observe(positive,z,chat="C")
        self.assertFalse(latch.start())                             # One remains depleted
        expired=(47,now-1000,now-1)
        observe(positive,expired,chat="C")
        self.assertFalse(latch.start())
        msg=observe(positive,low,chat="C")
        self.assertTrue(latch.start())
        deadline=latch.pose_until
        self.assertTrue(latch.active(msg))
        observe(positive,low,chat="C")
        self.assertFalse(latch.start())
        self.assertEqual(latch.pose_until,deadline)
        observe(z,z,chat="C")
        observe(positive,low,chat="C")
        self.assertFalse(latch.start())                             # Replaying old records is silent
        observe(z,z,chat="D")
        observe(sample(4,1,4),low,chat="D")
        self.assertFalse(latch.start())                             # Same timestamp edited in place
        observe(sample(4,3,0),sample(89,3,0),chat="D")
        self.assertFalse(latch.start())                             # Window itself never advanced
        observe(positive,low,chat="E")
        self.assertFalse(latch.start())                             # Different conversation
        observe(z,z,chat="F")
        observe(positive,low,chat="F",source="second-profile")
        self.assertFalse(latch.start())                             # Different account source
        observe(z,None,chat=None)
        observe(positive,None,chat=None)
        self.assertFalse(latch.start())                             # Unknown conversation identity

    def test_revival_pose_reply_approval_and_return_to_dizzy(self):
        self.enterContext(patch.object(cw.time,"localtime",return_value=SimpleNamespace(tm_hour=12)))
        self.w._opening_pending = False
        self.host_visible(True)
        t=int(time.time()*1000)-5000
        def status(pct,seq,*,alerts=()):
            self.w.status_fetched.emit({"ok":True,"activeConv":{"id":"A"},"isThinking":True,
                "waitingAlerts":list(alerts),"quota":{"sourcePath":"first-profile",
                "fiveHourRemainingPct":pct,"fiveHourSampleAt":t+seq*300,"fiveHourValidUntilMs":t+60000+seq*300}})
        self.assertTrue((cw.FRAMES_DIR/"revived.png").is_file())
        self.assertFalse(self.w._frames["revived"].isNull())
        self.assertNotEqual(self.w._frames["revived"].toImage(),self.w._frames["dead"].toImage())
        status(0,1)
        self.assertEqual(self.w._effective_expr(),"dead")
        alert={"convId":"A","kind":"permission","label":"等待审批"}
        status(12,2,alerts=[alert])
        self.assertEqual(self.w._effective_expr(),"strict")
        self.assertEqual(self.w.bubble._mode,"alert")
        self.click(self.w)
        self.assertEqual(self.w.bubble._mode,"alert")
        status(12,2)
        revived=self.check_scene("quotaRevived")
        self.assertEqual(self.w._effective_expr(),"revived")
        deadline=self.w._revival.pose_until
        self.assertAlmostEqual(deadline-time.monotonic(),5.,delta=.35)
        self.click(self.w.bubble)
        self.assertEqual(self.body(),revived[1])
        self.click(self.w)
        self.click(self.w)
        self.click(self.w)
        self.assertEqual(self.w._effective_expr(),"revived")
        self.assertEqual(self.w._revival.pose_until,deadline)
        status(12,2)
        self.assertEqual(self.w._revival.pose_until,deadline)
        with patch.object(cw.time,"monotonic",return_value=deadline+.001):
            self.w._present_ambient()
            self.assertEqual(self.w._effective_expr(),"dizzy")
            self.check_scene("quotaLow")
            status(12,2)
            self.assertEqual(self.w._effective_expr(),"dizzy")
        status(0,3)
        status(67,4)
        self.assertEqual(self.w._effective_expr(),"revived")
        self.w.status["quota"]["fiveHourValidUntilMs"]=t
        self.w._present_ambient()
        self.assertEqual(self.w._effective_expr(),"think")
        self.assertNotEqual(self.w._ambient_scene,"quotaRevived")
        self.w._advance_poke_bubble()
        self.assertNotEqual(self.w._effective_expr(),"revived")

    def test_revival_dialogue_remains_answerable_after_the_five_second_portrait(self):
        self.w._opening_pending = False
        self.host_visible(True)
        t=int(time.time()*1000)-5000
        for i,pct in enumerate((0,12)):
            self.w.status_fetched.emit({"ok":True,"activeConv":{"id":"A"},"quota":{"sourcePath":"test-profile",
                "weeklyRemainingPct":pct,"weeklySampleAt":t+i*500,"weeklyValidUntilMs":t+60000+i*500}})
        lines=self.check_scene("quotaRevived")
        self.assertEqual(self.w._effective_expr(),"revived")
        self.assertAlmostEqual(self.w._revival.reply_until-self.w._revival.pose_until,3.,delta=.001)
        QtTest.QTest.qWait(6900)
        self.assertEqual(self.w._effective_expr(),"dizzy")
        self.assertEqual(self.body(),lines[0])
        self.assertEqual(self.w._ambient_scene,"quotaRevived")
        self.click(self.w.bubble)
        self.assertEqual(self.body(),lines[1])
        self.assertEqual(self.w._effective_expr(),"dizzy")
        QtTest.QTest.qWait(1300)
        self.assertEqual(self.body(),lines[1])       # The second bubble gets its usual reading time
        self.w.bubble.hide()
        self.w._present_ambient()
        self.check_scene("quotaLow")

    def test_docked_clip_edges_during_bob_press_release_combo_and_window_moves(self):
        from math import ceil, pi
        widget = self.w
        point = QtCore.QPointF
        rgba = QtGui.QImage.Format.Format_ARGB32_Premultiplied
        # Paint only the actual source sprite's two cut rows, preserving their original alpha.
        sprite = widget._frames["shy"].toImage()
        width, height = sprite.width(), sprite.height()
        strips = QtGui.QImage(sprite.size(),rgba)
        strips.fill(QtCore.Qt.GlobalColor.transparent)
        for x in range(width):
            strips.setPixelColor(x,height-1,sprite.pixelColor(x,height-1))
        for y in range(height):
            strips.setPixelColor(width-1,y,sprite.pixelColor(width-1,y))
        self.assertGreater(sum(bool(strips.pixelColor(width-1,y).alpha()) for y in range(height)),height//3)
        self.assertGreater(sum(bool(strips.pixelColor(x,height-1).alpha()) for x in range(width)),width//2)
        frames = []
        for phase,duration in (("press",.070),("poke",.380),("combo",2.2)):
            for n in range(ceil(duration*60)+1):
                frames.append((phase,min(duration,n/60),0.))
        for i in range(11):
            frames.append(("",0.,i*pi/5))
        widget._motion = True
        for size in (72,116,220):
            widget.prefs["size"] = size
            widget._resize_for_prefs()
            half=size/2
            target=QtCore.QRectF(-half,-half,size,size)
            for dpr in (1.,1.25,2.):
                for right,bottom in ((-300,554),(1080,754),(2521,-90)):
                    px,py,pw,ph = widget._compute_target_phys_pos(right,bottom,dpr)
                    self.assertEqual((px+pw,py+ph),(right,bottom))
                for index,(phase,elapsed,bob) in enumerate(frames):
                    motion=widget._poke_motion
                    motion.phase, motion.started = phase,0.
                    motion.from_scale = (1.,1.) if phase=="press" else (1.06,.87)
                    widget._phase=bob
                    transform = widget._portrait_transform(size,elapsed,dpr)
                    right_top=transform.map(point(half,-half))
                    right_bottom=transform.map(point(half,half))
                    left_bottom=transform.map(point(-half,half))
                    gutter=1/dpr-1e-7
                    # The two dock edges may bleed, but the hair and soul on
                    # the free side must stay inside the actual painting area.
                    left_top=transform.map(point(-half,-half))
                    self.assertGreaterEqual(min(left_top.x(),left_bottom.x()),1/dpr,(size,dpr,phase,elapsed))
                    self.assertGreaterEqual(min(right_top.x(),right_bottom.x()),widget.width()+gutter)
                    self.assertGreaterEqual(min(left_bottom.y(),right_bottom.y()),widget.height()+gutter)
                    if index%8==0 or phase not in ("poke","combo"):
                        canvas=QtGui.QImage(round(widget.width()*dpr),round(widget.height()*dpr),rgba)
                        canvas.setDevicePixelRatio(dpr)
                        canvas.fill(QtCore.Qt.GlobalColor.transparent)
                        painter=QtGui.QPainter(canvas)
                        painter.setRenderHint(QtGui.QPainter.RenderHint.SmoothPixmapTransform)
                        painter.setWorldTransform(transform)
                        painter.drawImage(target,strips,QtCore.QRectF(strips.rect()))
                        painter.end()
                        image=canvas.constBits().tobytes()
                        self.assertEqual(image.count(0),len(image),(size,dpr,phase,elapsed))

    def test_shared_mouse_controls_and_standalone_fallback(self):
        self.host_visible(True)
        self.assertEqual(self.w.width() - self.w._pad_left, 116)
        self.assertEqual(self.w.height() - self.w._pad_top, 116)
        self.click(self.w)
        self.assertEqual(self.body(), "私人判词")
        self.click(self.w)
        self.assertEqual(self.body(), "私人判词")
        self.assertIsNone(self.w.dashboard)
        self.click(self.w)
        self.assertEqual(self.body(), self.expected.next("playful")[0])
        QtTest.QTest.mouseClick(self.w, QtCore.Qt.MouseButton.RightButton)
        self.w.bridge.open_shared_overview.assert_called_once_with()
        self.assertFalse(self.w.detail_card.isVisible())
        self.w.bridge.open_shared_overview.return_value = None
        with patch.object(QtWidgets.QToolTip, "showText") as notice:
            QtTest.QTest.mouseClick(self.w, QtCore.Qt.MouseButton.RightButton)
            notice.assert_called_once()
        self.assertFalse(self.w.detail_card.isVisible())
        self.w.bridge.open_shared_overview.return_value = False
        QtTest.QTest.mouseClick(self.w, QtCore.Qt.MouseButton.RightButton)
        self.assertTrue(self.w.detail_card.isVisible())
        self.w.detail_card.hide()
        with patch.object(self.w, "open_settings_dialog") as settings:
            QtTest.QTest.mouseClick(self.w, QtCore.Qt.MouseButton.RightButton, QtCore.Qt.KeyboardModifier.ShiftModifier)
            settings.assert_called_once_with()
        QtTest.QTest.mouseClick(self.w, QtCore.Qt.MouseButton.MiddleButton)
        self.assertTrue(self.w._collapsed)
        self.assertEqual(self.w.size(), QtCore.QSize(30, 30))
        self.assertFalse(self.w.bubble.isVisible())
        self.click(self.w)
        self.assertFalse(self.w._collapsed)
        self.assertEqual(self.w.width() - self.w._pad_left, 116)
        self.assertFalse(self.w.bubble.isVisible())

    def test_gemini_audio_gestures_and_motion_preference(self):
        self.w._opening_pending = False
        self.host_visible(True)
        self.w.prefs["soundEnabled"] = True
        gem = {"soundSet":"nya", "motionMode":"system"}
        self.enterContext(patch.object(self.w.feedback, "gemini", lambda: gem))
        self.w.feedback.shared = True
        voices = self.w.feedback.voices = Mock()
        reduced = self.enterContext(patch.object(cw, "motion_enabled", return_value=False))
        self.w._check_prefs_at = 0
        self.w._tick_animation()
        self.assertFalse(self.w._motion)
        left = QtCore.Qt.MouseButton.LeftButton
        for _ in range(3):
            self.click(self.w)
        self.assertEqual([c.args[0].stem for c in voices.play.call_args_list],
                         ["nya_press","nya_release","nya_press","nya_release","nya_press","combo_chime"])
        self.assertEqual(self.w._effective_expr(), "tsundere")
        self.assertEqual(self.w._particles, [])
        self.assertEqual(self.w._poke_motion.phase, "")
        self.assertEqual(self.body(), self.expected.next("playful")[0])
        voices.play.reset_mock()
        self.click(self.w.bubble)
        QtTest.QTest.mouseClick(self.w, QtCore.Qt.MouseButton.MiddleButton)
        self.click(self.w)
        QtTest.QTest.mouseClick(self.w, QtCore.Qt.MouseButton.RightButton)
        voices.play.assert_not_called()
        QtTest.QTest.mousePress(self.w,left)
        self.w._press_started -= .751
        QtTest.QTest.mouseRelease(self.w,left)
        self.assertEqual([c.args[0].stem for c in voices.play.call_args_list],["nya_press"])
        gem.pop("motionMode")
        self.w._check_prefs_at = 0
        self.w._tick_animation()
        self.assertTrue(self.w._motion)
        gem["motionMode"] = "full"
        self.w._check_prefs_at = 0
        self.w._tick_animation()
        self.assertTrue(self.w._motion)
        self.click(self.w)
        self.assertEqual(len(self.w._particles),3)
        self.assertEqual(self.w._poke_motion.phase,"poke")
        gem["motionMode"] = "system"
        reduced.return_value = True
        self.w._check_prefs_at = 0
        self.w._tick_animation()
        self.assertTrue(self.w._motion)
        reduced.return_value = False
        self.w._check_prefs_at = 0
        self.w._tick_animation()
        self.assertFalse(self.w._particles)
        self.assertEqual(self.w._poke_motion.phase,"")

    def test_thought_bubble_wrapping_scale_flip_hit_and_capture(self):
        self.host_visible(True)
        self.w._track_timer.stop()
        self.w._anim_timer.stop()
        bubble = self.w.bubble
        phrase = self.expected.pool("poke")[5][0]
        bubble.show_bubble("角色标题",phrase,"多余的提示",auto_hide_ms=8000)
        self.assertEqual((bubble.title,bubble.footer),("",""))
        self.assertEqual("".join(row[0] for row in bubble._rows),phrase)
        self.assertEqual(len(bubble._rows),2)
        screen = self.app.primaryScreen().availableGeometry()
        for scale in (.65,1,1.6):
            bubble.configure(scale,False)
            self.w.move(screen.right()-self.w.width()-10,screen.bottom()-self.w.height()-10)
            self.w._position_bubble()
            self.assertEqual((bubble.left,bubble.below),(False,False))
            self.assertEqual(bubble.size(),QtCore.QSize(round(222*scale),round(152*scale)))
            self.w.move(screen.left(),screen.top())
            self.w._position_bubble()
            self.assertEqual((bubble.left,bubble.below),(True,True))
            self.assertTrue(screen.contains(bubble.geometry()))
            self.assertFalse(bubble.grab().isNull())
        bubble.configure(1,False)
        self.w.move(screen.right()-self.w.width()-10,screen.bottom()-self.w.height()-10)
        self.w._position_bubble()
        self.w._set_temp_expr("shy",1)
        capture = os.environ.get("JIMI_BUBBLE_CAPTURE_DIR")
        if capture:
            scene = bubble.geometry().united(self.w.geometry())
            canvas = QtGui.QImage(scene.size(),QtGui.QImage.Format.Format_ARGB32_Premultiplied)
            canvas.fill(QtCore.Qt.GlobalColor.transparent)
            painter = QtGui.QPainter(canvas)
            painter.drawPixmap(self.w.pos()-scene.topLeft(), self.w.grab())
            painter.drawPixmap(bubble.pos()-scene.topLeft(),bubble.grab())
            painter.end()
            folder=Path(capture)
            folder.mkdir(parents=True,exist_ok=True)
            self.assertTrue(canvas.save(str(folder/"claude-bubble.png")))
        point = QtCore.QPointF(bubble.width()/2,bubble.height()/3)
        self.app.sendEvent(bubble,QtGui.QEnterEvent(point,point,point))
        self.assertFalse(bubble._timer.isActive())
        self.app.sendEvent(bubble,QtCore.QEvent(QtCore.QEvent.Type.Leave))
        self.assertTrue(bubble._timer.isActive())
        self.click(bubble)
        self.assertEqual(self.body(),"私人判词")
        self.status(alerts=[{"convId":"test","kind":"permission","projectName":"气泡测试","label":"终端命令待授权","summary":"git status"}])
        self.assertEqual(bubble._mode,"alert")
        self.assertTrue(bubble.windowFlags() & QtCore.Qt.WindowType.WindowTransparentForInput)
        self.assertIn("气泡测试",bubble.title)
        self.assertTrue(bubble._timer.isActive())
        self.assertLessEqual(bubble._timer.remainingTime(),4200)
        self.assertEqual(bubble.body,"终端命令待授权\ngit status")

    def test_text_ink_centered_in_ellipse_for_dialogue_and_approval(self):
        bubble = self.w.bubble
        for text, title, footer, count in (("我有点头晕。","","",1), ("这行说完。\n再接一句。","","",2),
                                            ("这行说完。\n再接一句。\n还有一句。","","",3),
                                            ("等待许可\n查看工作区","【项目】确认","先看清请求。",4)):
            for below in (False,True):
                for left in (False,True):
                    bubble.configure(1,False,left,below)
                    bubble.show_bubble(title,text,footer,mode="alert" if title else "normal",auto_hide_ms=0)
                    self.assertEqual(len(bubble._rows),count)
                    img=bubble.grab().toImage()
                    colors={QtGui.QColor(row[3]).rgb() for row in bubble._rows}
                    cy=95 if below else 57
                    xs,ys=[],[]
                    for y in range(cy-40,cy+41):
                        for x in range(30,193):
                            if img.pixelColor(x,y).rgb() in colors:
                                xs.append(x)
                                ys.append(y)
                    self.assertTrue(xs)
                    self.assertAlmostEqual((min(xs)+max(xs))/2,111,delta=3)
                    self.assertAlmostEqual((min(ys)+max(ys))/2,cy,delta=2.5)

    def test_stale_native_extent_repaired_in_both_axes_and_right_bottom_remain_docked(self):
        # QWidget's fixed logical size can survive a display transition while
        # the real layered window keeps its old physical size, clipping the art.
        import subprocess
        program = r"""
from PySide6 import QtCore, QtWidgets
import win32_tracker as win
import claude_widget as cw
app=QtWidgets.QApplication([])
window=QtWidgets.QWidget(None, QtCore.Qt.WindowType.FramelessWindowHint | QtCore.Qt.WindowType.Tool)
window.setAttribute(QtCore.Qt.WidgetAttribute.WA_DontShowOnScreen)
window.setAttribute(QtCore.Qt.WidgetAttribute.WA_TranslucentBackground)
window.setFixedSize(140,150)
window._collapsed=False
window.show()
app.processEvents()
hwnd=int(window.winId())
tracker=win.Win32ClaudeTracker()
tracker.find_covering_window_above=lambda *_:0
try:
    dpr=window.devicePixelRatioF()
    # Target-monitor DPI can lag Qt's actual canvas on remote desktop reconnect.
    left,top,_,_=win.get_window_phys_rect(hwnd)
    expected=window.minimumSize()*dpr
    right,bottom=left+expected.width(),top+expected.height()
    target=cw.ClaudeMascotWidget._compute_target_phys_pos(window, right,bottom, dpr+.5)
    x,y,w,h=target
    assert (w,h)==(expected.width(),expected.height())
    assert (x+w,y+h)==(right,bottom)
    flags=win.SWP_NOACTIVATE|win.SWP_NOZORDER|win.SWP_NOSENDCHANGING
    for bad_w,bad_h in ((w-36,h),(w,h-27),(w-36,h-27),(w+32,h+21)):
        # Include the already-correct origin: the old early return masked this case.
        win.user32.SetWindowPos(hwnd, None, x,y,bad_w,bad_h,flags)
        assert win.get_window_phys_rect(hwnd)==(x,y,x+bad_w,y+bad_h)
        tracker.sync_bonded_layer(hwnd,0,0,*target)
        app.processEvents()
        assert win.get_window_phys_rect(hwnd)==(x,y,right,bottom), (target,win.get_window_phys_rect(hwnd))
finally:
    window.close()
"""
        env = {**os.environ, "QT_QPA_PLATFORM":"windows", "PYTHONIOENCODING":"utf-8"}
        subprocess.run([sys.executable,"-c",program],env=env,check=True,
                       cwd=Path(__file__).resolve().parents[1]/"widget",timeout=15)

    def test_windows_reuses_approval_bubble_without_intercepting_next_click(self):
        # The offscreen Qt plugin cannot reveal stale WS_EX_TRANSPARENT bits on a real HWND.
        import subprocess
        program = """
import ctypes
from ctypes import wintypes
from PySide6 import QtCore, QtWidgets
from speech_bubble import SpeechBubbleWindow
app = QtWidgets.QApplication([])
bubble = SpeechBubbleWindow()
bubble.setAttribute(QtCore.Qt.WidgetAttribute.WA_DontShowOnScreen)
for approval in (False, True, False):
    bubble.show_bubble('项目', '终端命令待审核', mode='alert' if approval else 'normal', click_through=approval)
    app.processEvents()
    style = ctypes.windll.user32.GetWindowLongW(wintypes.HWND(int(bubble.winId())), -20)
    assert style & 0x08000000
    assert bool(style & 0x20) == approval
bubble.close()
"""
        env = {**os.environ,"QT_QPA_PLATFORM":"windows","PYTHONIOENCODING":"utf-8"}
        subprocess.run([sys.executable,"-c",program],env=env,check=True,
                       cwd=Path(__file__).resolve().parents[1]/"widget",timeout=10)

    def test_launch_shared_overview_with_registered_node(self):
        with tempfile.TemporaryDirectory(prefix="Claude 统一挂件 ") as folder, patch.dict(os.environ, {
            "JIMI_OBSERVER_HOME": folder, "CLAUDE_OBSERVER_DATA_DIR": folder, "CLAUDE_OBSERVER_NODE_EXE": "",
        }):
            root = Path(folder)
            node = shutil.which("node")
            self.assertIsNotNone(node)
            (root / "runtime.json").write_text(json.dumps({"node": node}), encoding="utf-8")
            bridge = cw.LocalServerBridge()
            self.assertFalse(bridge.open_shared_overview())
            (root / "overview.cjs").write_text(
                "require('node:fs').writeFileSync('args.json', JSON.stringify(process.argv.slice(2)));",
                encoding="utf-8")
            launch = cw.subprocess.Popen
            children = []
            def start(*args, **kwargs):
                children.append(launch(*args, **kwargs))
                return children[-1]
            with patch.object(cw.subprocess, "Popen", start):
                self.assertTrue(bridge.open_shared_overview())
            self.assertEqual(children[0].wait(timeout=3), 0)
            result = root / "args.json"
            self.assertEqual(json.loads(result.read_text(encoding="utf-8")), ["--open", "claude"])

    def test_press_release_reentry_cancel_and_fold(self):
        self.w._opening_pending = False
        self.host_visible(True)
        self.w._set_temp_expr("idle", 1)
        center = QtCore.QPoint(self.w.width() - 55, self.w.height() - 55)
        left = QtCore.Qt.MouseButton.LeftButton
        capture = os.environ.get("JIMI_MOTION_CAPTURE_DIR")
        def frame(name):
            self.w.repaint()
            pixmap = self.w.grab()
            self.assertFalse(pixmap.isNull())
            if capture:
                target = QtGui.QImage(160,160,QtGui.QImage.Format.Format_ARGB32_Premultiplied)
                target.fill(QtCore.Qt.GlobalColor.transparent)
                painter = QtGui.QPainter(target)
                painter.drawPixmap(138 - self.w.width(), 138 - self.w.height(), pixmap)
                painter.end()
                folder = Path(capture)
                folder.mkdir(parents=True, exist_ok=True)
                self.assertTrue(target.save(str(folder / (name + ".png"))))
            return self.w._poke_motion.sample(time.monotonic())

        self.assertEqual(frame("idle"), (1,1,1,1,0,0))
        QtTest.QTest.mousePress(self.w, left, pos=center)
        QtTest.QTest.qWait(105)
        self.assertEqual(frame("pressed")[:2], (1.06,.87))
        QtTest.QTest.qWait(75)
        self.assertEqual(self.w._poke_motion.sample(time.monotonic())[:2], (1.06,.87))
        self.assertEqual(self.calls.call_count, 0)
        QtTest.QTest.mouseRelease(self.w, left, pos=center)
        QtTest.QTest.qWait(145)
        ox, oy, ix, iy, angle, _ = frame("overshoot")
        self.assertLess(ox*ix, 1)
        self.assertGreater(oy*iy, 1.025)
        self.assertGreater(angle, 1)
        self.assertEqual(self.body(), "私人判词")
        QtTest.QTest.qWait(350)
        self.assertEqual(frame("settled"), (1,1,1,1,0,0))
        self.assertEqual(self.w._effective_expr(), "shy")
        QtTest.QTest.mouseClick(self.w,left,pos=center)
        QtTest.QTest.mouseClick(self.w,left,pos=center)
        self.assertEqual(self.w._poke_motion.phase, "combo")
        self.assertEqual(self.body(), self.expected.next("playful")[0])
        QtTest.QTest.qWait(240)
        self.assertLess(self.w._poke_motion.sample(time.monotonic())[-1], -2)
        QtTest.QTest.mousePress(self.w,left,pos=center)
        self.assertEqual(self.w._poke_motion.phase, "press")
        QtTest.QTest.mouseMove(self.w, center + QtCore.QPoint(15,0))
        QtTest.QTest.mouseRelease(self.w,left,pos=center + QtCore.QPoint(15,0))
        self.assertEqual(self.calls.call_count, 3)
        self.assertEqual(self.w._poke_motion.phase, "")
        QtTest.QTest.mousePress(self.w,left,pos=center)
        self.w.collapse_to_corner_tab()
        self.w.expand_from_corner_tab()
        QtTest.QTest.mouseRelease(self.w,left,pos=center)
        self.assertEqual(self.calls.call_count, 3)
        self.assertEqual(self.w._poke_motion.sample(time.monotonic()), (1,1,1,1,0,0))

    def test_working_animation_matches_codex_gemini_bounce_and_keeps_docked_edges(self):
        self.w._opening_pending = False
        self.host_visible(True)
        self.w._motion = True
        self.status(50, 80, conv_id="W", thinking=True)
        self.assertEqual(self.w._effective_expr(), "think")
        self.assertTrue(self.w._is_working_motion())
        self.assertEqual(self.w._anim_timer.interval(), 33)

        # Verify exact 0.68s keyframes: 0.0 -> (1, 1), 0.35 -> squish, 0.70 -> stretch
        sx0, sy0 = cw.working_motion_sample(0.0, 116)
        sx1, sy1 = cw.working_motion_sample(0.35, 116)
        sx2, sy2 = cw.working_motion_sample(0.70, 116)
        self.assertEqual((sx0, sy0), (1.0, 1.0))
        self.assertAlmostEqual(sx1, 1.02)
        self.assertAlmostEqual(sy1, 0.98 - 1.0 / 116)
        self.assertAlmostEqual(sx2, 0.99)
        self.assertAlmostEqual(sy2, 1.02 + 2.0 / 116)

        point = QtCore.QPointF
        for size in (72, 116, 220):
            self.w.prefs["size"] = size
            self.w._resize_for_prefs()
            half = size / 2
            for dpr in (1.0, 1.25, 2.0):
                for u in (0.0, 0.18, 0.35, 0.52, 0.70, 0.85, 0.99):
                    self.w._work_phase = u
                    tr = self.w._portrait_transform(size, 0.0, dpr)
                    rt = tr.map(point(half, -half))
                    rb = tr.map(point(half, half))
                    lb = tr.map(point(-half, half))
                    lt = tr.map(point(-half, -half))
                    gutter = 1 / dpr - 1e-7
                    self.assertGreaterEqual(min(lt.x(), lb.x()), 1 / dpr)
                    self.assertGreaterEqual(min(rt.x(), rb.x()), self.w.width() + gutter)
                    self.assertGreaterEqual(min(lb.y(), rb.y()), self.w.height() + gutter)

    def test_never_topmost_and_yields_to_topmost_and_covering_windows(self):
        import subprocess
        program = r"""
from ctypes import wintypes as wt
from PySide6 import QtCore, QtWidgets
import win32_tracker as win

app = QtWidgets.QApplication([])
def make_win(topmost=False):
    flags = QtCore.Qt.WindowType.FramelessWindowHint
    if topmost:
        flags |= QtCore.Qt.WindowType.WindowStaysOnTopHint
    w = QtWidgets.QWidget(None, flags)
    w.setGeometry(-3200, -3200, 640, 480)
    w.show()
    return w

host = make_win(False)
cover_norm = make_win(False)
cover_top = make_win(True)
widget = QtWidgets.QWidget(None, QtCore.Qt.WindowType.FramelessWindowHint | QtCore.Qt.WindowType.Tool)
widget.setGeometry(-2700, -2870, 140, 150)
widget.show()
app.processEvents()

h_host = int(host.winId())
h_norm = int(cover_norm.winId())
h_top = int(cover_top.winId())
h_wid = int(widget.winId())

tracker = win.Win32ClaudeTracker()
tracker._own_pid = -1  # Allow same-process test windows to act as distinct desktop apps
tracker._is_cloaked = lambda *_: False
own = {h_wid}
flags = win.SWP_NOMOVE | win.SWP_NOSIZE | win.SWP_NOACTIVATE | win.SWP_NOOWNERZORDER
hl, ht, hr, hb = win.get_window_phys_rect(h_host)
wx, wy, ww, wh = hr - 140, hb - 150, 140, 150

try:
    # 1. Uncovered (move covers away): widget bonds right above host, NEVER WS_EX_TOPMOST, strictly below topmost window.
    cover_norm.setGeometry(-9000, -9000, 300, 300)
    cover_top.setGeometry(-9000, -9000, 300, 300)
    win.user32.SetWindowPos(wt.HWND(h_wid), win.HWND_TOPMOST, 0, 0, 0, 0, flags)  # Simulate stale topmost state
    app.processEvents()
    tracker.sync_bonded_layer(h_wid, h_host, -2, wx, wy, ww, wh, own)
    ex = int(win.user32.GetWindowLongW(wt.HWND(h_wid), win.GWL_EXSTYLE))
    assert (ex & win.WS_EX_TOPMOST) == 0, "widget must never retain WS_EX_TOPMOST"
    assert tracker.last_layer_mode == "topmost-uncovered"
    assert tracker.fully_covered is False
    assert tracker._is_below_window(h_wid, h_top), "widget must stay below WS_EX_TOPMOST windows"
    assert tracker._is_below_window(h_host, h_wid), "widget must stay above uncovered Claude host"

    # 2. Covered by a normal window above host: detected as covered and kept strictly below the covering window.
    cover_norm.setGeometry(-3200, -3200, 640, 480)
    win.user32.SetWindowPos(wt.HWND(h_norm), win.HWND_TOP, 0, 0, 0, 0, flags)
    win.user32.SetWindowPos(wt.HWND(h_host), wt.HWND(h_norm), 0, 0, 0, 0, flags)
    app.processEvents()
    tracker.sync_bonded_layer(h_wid, h_host, -2, wx, wy, ww, wh, own)
    assert tracker.last_layer_mode == "sandwiched-covered"
    assert tracker.fully_covered is True
    assert tracker._is_below_window(h_wid, h_norm), "widget must stay below normal foreground window"

    # 3. Covered ONLY by a WS_EX_TOPMOST window (e.g. fullscreen/borderless game): STILL detected as covered!
    cover_norm.setGeometry(-9000, -9000, 300, 300)
    cover_top.setGeometry(-3200, -3200, 640, 480)
    app.processEvents()
    tracker.sync_bonded_layer(h_wid, h_host, -2, wx, wy, ww, wh, own)
    assert tracker.last_layer_mode == "sandwiched-covered"
    assert tracker.fully_covered is True
    assert tracker._is_below_window(h_wid, h_top), "widget must stay below topmost fullscreen game"
finally:
    for w in (widget, cover_top, cover_norm, host):
        w.close()
"""
        env = {**os.environ, "QT_QPA_PLATFORM": "windows", "PYTHONIOENCODING": "utf-8"}
        subprocess.run([sys.executable, "-c", program], env=env, check=True,
                       cwd=Path(__file__).resolve().parents[1] / "widget", timeout=15)

    def wait_for_handoff(self):
        end = time.monotonic() + 4.
        while self.w._handoff_pending and time.monotonic() < end:
            QtTest.QTest.qWait(10)
        self.assertFalse(self.w._handoff_pending)

    def test_handoff_does_not_block_the_ui_or_overwrite_after_a_switch(self):
        self.w.status = {"activeConv": {"id": "original"}}
        gui = threading.current_thread()
        started, release = threading.Event(), threading.Event()
        threads = []

        def slow(path):
            threads.append(threading.current_thread())
            started.set()
            release.wait(1.)
            return {"ok": True, "markdown": "stale"}

        self.w.bridge.get_json.side_effect = slow
        QtWidgets.QApplication.clipboard().setText("keep")
        self.w.copy_smart_handoff()
        self.assertTrue(started.wait(1.))
        self.assertIsNot(threads[0], gui)
        self.w.copy_smart_handoff()
        self.w.status = {"activeConv": {"id": "new"}}
        release.set()
        self.wait_for_handoff()
        self.assertEqual(len(threads), 1)
        self.assertEqual(QtWidgets.QApplication.clipboard().text(), "keep")

    def test_preview_frame_cache_is_bounded_and_freed_when_hidden(self):
        frames = cw.PortraitFrames()
        self.assertEqual(len(frames), 0)
        for pose in cw.FRAMES:
            self.assertFalse(frames[pose].isNull(), pose)
            self.assertLessEqual(len(frames), 4)
        self.host_visible(True)
        self.assertFalse(self.w._frames["idle"].isNull())
        self.host_visible(False)
        self.assertFalse(self.w._frames)

    def test_shared_poll_sleeps_while_covered_and_wakes_on_visibility_or_sound(self):
        self.w.feedback.shared = True
        settings = {"completionSound": False}
        self.w.feedback.gemini = lambda: settings
        self.tracker.fully_covered = False
        self.w._poll_timer.start(2500)
        self.host_visible(True)
        self.w._trigger_async_poll.reset_mock()
        self.tracker.fully_covered = True
        self.w._sync_poll_interval()
        self.assertTrue(self.w._poll_suspended)
        self.assertFalse(self.w._poll_timer.isActive())
        self.tracker.fully_covered = False
        self.w._sync_poll_interval()
        self.w._trigger_async_poll.assert_called_once()
        self.assertTrue(self.w._poll_timer.isActive())
        self.host_visible(False)
        self.assertFalse(self.w._poll_timer.isActive())
        settings["completionSound"] = True
        self.w._check_completion_at = 0.
        self.w._sync_poll_interval()
        self.assertTrue(self.w._poll_timer.isActive())
        self.assertEqual(self.w._poll_timer.interval(), 12000)

    def test_handoff_copy_without_a_session_explains_instead_of_raising(self):
        self.w._opening_pending = False
        self.host_visible(True)
        self.w.status = {"ok": True, "activeConv": None}
        self.w.bridge.get_json.return_value = {"ok": False, "error": "暂无会话"}
        self.w.copy_smart_handoff()
        self.wait_for_handoff()
        self.assertTrue(self.w.bridge.get_json.call_args[0][0].endswith("convId="))
        self.assertIn("暂时没有可交接的会话", self.body())
        self.w.status = {"ok": True, "activeConv": {"id": "abc"}}
        self.w.bridge.get_json.return_value = {"ok": True, "markdown": "# 交接", "projectName": "demo"}
        self.w.copy_smart_handoff()
        self.wait_for_handoff()
        self.assertTrue(self.w.bridge.get_json.call_args[0][0].endswith("convId=abc"))
        self.assertEqual(QtWidgets.QApplication.clipboard().text(), "# 交接")
        self.assertIn("demo", self.body())

    def test_dashboard_requests_run_in_order_off_the_gui_thread(self):
        gui = threading.current_thread()
        seen = []
        def slow(path, timeout=2.5):
            seen.append((path.split("?")[0], threading.current_thread() is gui))
            time.sleep(.2)
            if path.startswith("/api/status"):
                conv = {"id": "c1", "contextPct": 42, "modelShort": "Opus", "projectName": "demo", "title": "t"}
                return {"ok": True, "totalConversations": 1, "quota": {}, "today": {}, "activeConv": conv, "conversations": [conv]}
            if path.startswith("/api/handoff-summary"):
                return {"ok": True, "markdown": "交接内容", "projectName": "demo"}
            return None
        self.w.bridge.get_json.side_effect = slow
        dash = cw.DashboardWindow(self.w.bridge, False, self.w.dialogue)
        self.addCleanup(dash.deleteLater)
        self.addCleanup(dash.close)
        self.addCleanup(dash.stop_worker)
        started = time.monotonic()
        dash.refresh_all(force=True)
        self.assertLess(time.monotonic() - started, .15, "the window must not wait for the server")
        dash.wait_idle(5)
        self.assertEqual(dash._pending, 0)
        self.assertEqual(dash._kpis["ctx"][0].text(), "42.0%")
        self.assertEqual(dash.txt_handoff.toPlainText(), "交接内容")
        self.assertEqual([p for p, _ in seen], ["/api/status", "/api/daily-tokens", "/api/context-breakdown", "/api/handoff-summary"])
        self.assertFalse(any(on_gui for _, on_gui in seen))


class ServerBridgeTest(unittest.TestCase):
    """The widget's local HTTP server: reuse, ownership and cleanup."""

    def setUp(self):
        self.folder = tempfile.mkdtemp(prefix="claude-bridge-")
        self.addCleanup(shutil.rmtree, self.folder, True)
        self.enterContext(patch.dict(os.environ, {"CLAUDE_OBSERVER_DATA_DIR": self.folder}))
        self.bridge = cw.LocalServerBridge()
        self.started = []

    def publish(self, **info):
        (Path(self.folder) / "server_info.json").write_text(json.dumps({"port": 1234, "token": "t", **info}), encoding="utf-8")

    def popen(self, args, **kwargs):
        self.started.append(args)
        self.publish(port=5678, ownerPid=os.getpid())
        return Mock()

    def test_server_of_a_dead_widget_is_replaced_by_one_watching_this_widget(self):
        gone = subprocess.Popen([sys.executable, "-c", "pass"])
        gone.wait()
        self.publish(ownerPid=gone.pid)
        with patch.object(cw.LocalServerBridge, "_probe_health", return_value=True), \
                patch.object(cw.subprocess, "Popen", self.popen), patch.object(cw.time, "sleep"):
            self.assertTrue(self.bridge.ensure_started())
        self.assertEqual(self.started[0][1:], [str(cw.SERVER_SCRIPT), "--parent-pid", str(os.getpid())])
        self.assertEqual((self.bridge.port, self.bridge._owns_server), (5678, True))

    def test_server_of_a_running_widget_is_reused(self):
        self.publish(ownerPid=os.getppid())
        with patch.object(cw.LocalServerBridge, "_probe_health", return_value=True), \
                patch.object(cw.subprocess, "Popen", self.popen):
            self.assertTrue(self.bridge.ensure_started())
        self.assertEqual((self.started, self.bridge.port, self.bridge._owns_server), ([], 1234, False))

    def test_server_that_never_answers_is_not_left_running(self):
        proc = Mock()
        clock = iter([0.0, 1.0, 9.0])
        with patch.object(cw.subprocess, "Popen", return_value=proc), \
                patch.object(cw, "time", SimpleNamespace(time=lambda: next(clock), sleep=lambda _: None)):
            self.assertFalse(self.bridge.ensure_started())
        proc.terminate.assert_called_once()
        self.assertFalse(self.bridge._owns_server)


if __name__ == "__main__":
    unittest.main()
