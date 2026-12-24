"""Stopping in, and stepping through, the Python code of keywords."""
import os
import sys
import sysconfig

from .breakpoints import normalize

OWN = normalize(os.path.dirname(__file__))
STDLIB = [normalize(sysconfig.get_path(name)) for name in ("stdlib", "platstdlib")]
INSTALLED = tuple(os.path.normcase(os.sep + name + os.sep)
                  for name in ("site-packages", "dist-packages"))


class PythonTracer:
    def __init__(self, debugger):
        self.debugger = debugger
        self.just_my_code = True
        self.step_frame = None  # Frame that `over` and `out` are relative to.
        self._installed = False
        self._files = {}  # co_filename -> (normalized path, whether to step into it)

    def sync(self):
        """Tracing slows Python code down: have it on only when something needs it."""
        debugger = self.debugger
        needed = debugger.enabled and (debugger.breakpoints.has_python
                                       or debugger.mode == "in" or self.step_frame is not None)
        if needed != self._installed:
            self._installed = needed
            sys.settrace(self._on_call if needed else None)

    def _file(self, filename):
        if filename not in self._files:
            path = normalize(filename)
            self._files[filename] = path, not filename.startswith("<") and self._is_mine(path)
        return self._files[filename]

    def _is_mine(self, path):
        import robot

        package = normalize(os.path.dirname(robot.__file__)) + os.sep
        if path.startswith(OWN + os.sep) or path == normalize(sys.argv[0]):
            return False
        if path.startswith(package):
            return not self.just_my_code and path.startswith(package + "libraries" + os.sep)
        if any(part in path for part in INSTALLED):
            return not self.just_my_code
        return not any(path.startswith(root + os.sep) for root in STDLIB)

    def _is_shown(self, frame):
        path, mine = self._file(frame.f_code.co_filename)
        return mine or self.debugger.breakpoints.has(path)

    def stack(self):
        """User's Python frames that are being executed, outermost first."""
        frames, frame = [], sys._getframe(1)
        while frame:
            if self._is_shown(frame):
                frames.append(frame)
            frame = frame.f_back
        frames.reverse()
        return frames

    def _on_call(self, frame, event, arg):
        debugger = self.debugger
        if debugger.paused or debugger.evaluating is not None or not debugger.enabled:
            return None
        path, mine = self._file(frame.f_code.co_filename)
        stepping_in = (debugger.mode == "in" and mine and debugger.entries
                       and frame.f_code.co_name != "<module>")
        return self._on_event if stepping_in or debugger.breakpoints.has(path) else None

    def _on_event(self, frame, event, arg):
        debugger = self.debugger
        if not debugger.enabled:
            return None
        if event == "line":
            reason = debugger.python_stop_reason(
                self._file(frame.f_code.co_filename)[0], frame,
                step=debugger.mode == "in" or debugger.mode == "over" and frame is self.step_frame)
            if reason:
                debugger.pause(reason)
        elif event == "return" and (debugger.mode == "in" or frame is self.step_frame):
            self._leave(frame)
        return self._on_event

    def _leave(self, frame):
        """Continue a step in the calling Python function, or in Robot data."""
        stack = self.stack()
        first = self.debugger.entries[-1].python_depth if self.debugger.entries else 0
        callers = stack[first:stack.index(frame)] if frame in stack else []
        caller = callers[-1] if callers else None
        if caller:
            caller.f_trace = self._on_event
        if self.debugger.mode != "in":
            self.step_frame = caller
            self.debugger.mode = "over"
