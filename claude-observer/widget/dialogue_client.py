"""Run the bundled observer dialogue module in the widget's Qt JavaScript engine."""
from __future__ import annotations

from pathlib import Path

from PySide6.QtQml import QJSEngine


class Dialogue:
    def __init__(self) -> None:
        self._engine = QJSEngine()
        script = Path(__file__).with_name("dialogue.js")
        api = self._engine.evaluate(script.read_text(encoding="utf-8"), str(script))
        if api.isError():
            raise RuntimeError(api.toString())
        self._dialogue = api.property("createDialogue").call()
        self._labels: dict[str, str] = {}

    def _call(self, method: str, *args):
        result = self._dialogue.property(method).call([self._engine.toScriptValue(arg) for arg in args])
        if result.isError():
            event = args[0] if args else ""
            raise RuntimeError(f"Dialogue {method}({event}): {result.toString()}")
        return result.toVariant()

    def first(self, event: str, **values) -> str:
        if values:
            return self._call("first", event, values)
        if event not in self._labels:
            self._labels[event] = self._call("first", event)
        return self._labels[event]

    def next(self, event: str, **options) -> list[str]:
        return self._call("next", event, options)

    def pool(self, event: str) -> list[list[str]]:
        return self._call("pool", event)

    def reply_state(self) -> dict:
        return self._call("replyState")

    def take_reply(self) -> str | None:
        return self._call("takeReply")

    def clear_reply(self) -> None:
        self._call("clearReply")

    def register_tap(self) -> bool:
        return self._call("registerTap")

    def reset_taps(self) -> None:
        self._call("resetTaps")

    def close(self) -> None:
        # Release JS handles before their engine, while the GUI application still exists.
        self._dialogue = None
        self._engine = None
