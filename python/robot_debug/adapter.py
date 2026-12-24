"""Handles client requests and runs Robot Framework on the main thread."""
import _thread
import atexit
import glob
import os
import re
import sys
import threading

import robot_debug

from .debugger import Debugger
from .protocol import Channel
from .retry import install as install_retry

CAPABILITIES = {
    "supportsConfigurationDoneRequest": True,
    "supportsConditionalBreakpoints": True,
    "supportsHitConditionalBreakpoints": True,
    "supportsLogPoints": True,
    "supportsEvaluateForHovers": True,
    "supportsSetVariable": True,
    "supportsExceptionInfoRequest": True,
    "supportsTerminateRequest": True,
    "supportsCompletionsRequest": True,
    # Space, because names of keywords have spaces
    "completionTriggerCharacters": ["$", "@", "&", "%", "{", ".", " "],
    "exceptionBreakpointFilters": [
        {"filter": "uncaught", "label": "Failed Keywords (Uncaught)", "default": True,
         "description": "Pause when a keyword fails and the failure is not handled by "
                        "TRY/EXCEPT or a keyword such as Run Keyword And Ignore Error."},
        {"filter": "all", "label": "Failed Keywords (All)", "default": False,
         "description": "Pause on every failing keyword, also when the failure is handled."},
    ],
}
NEEDS_PAUSE = {"stackTrace", "scopes", "variables", "setVariable", "evaluate",
               "exceptionInfo", "completions", "robotValues", "robotRetry",
               "continue", "next", "stepIn", "stepOut"}


def _command(path):
    """The path as typed in a shell. PowerShell runs a quoted path only after `&`."""
    if " " not in path:
        return path
    return ('& "%s"' if os.name == "nt" else '"%s"') % path


class Adapter:
    def __init__(self):
        self.channel = Channel()
        self.debugger = Debugger(self.channel)
        self.config = None
        self.ready = threading.Event()
        self.disconnected = threading.Event()
        self.running = False
        self.stopping = False
        try:
            import robot.version

            self.robot_error = None
            self.robot_version = robot.version.VERSION
        except ImportError as err:
            self.robot_error = str(err)

    # Reader thread

    def serve(self):
        while True:
            try:
                request = self.channel.read()
            except Exception:
                request = None
            if request is None:
                os._exit(1)  # The editor is gone: never leave an orphan behind.
            try:
                self._dispatch(request)
            except Exception as err:
                self.channel.fail(request, "%s: %s" % (type(err).__name__, err))

    def _dispatch(self, request):
        command = request["command"]
        if command in NEEDS_PAUSE:
            if self.debugger.paused:
                self.debugger.requests.put(request)
            elif command == "completions":
                self.channel.respond(request, {"targets": []})
            else:
                self.channel.fail(request, "Execution is not paused.")
            return
        handler = getattr(self, "on_" + command, None)
        if handler:
            handler(request, request.get("arguments") or {})
        else:
            self.channel.fail(request, "Unsupported request: %s" % command)

    def on_initialize(self, request, args):
        self.channel.respond(request, CAPABILITIES)

    def on_launch(self, request, args):
        if self.robot_error:
            self.channel.fail(
                request, "Cannot import Robot Framework with %s (%s). Install it with: "
                "%s -m pip install robotframework, or select another interpreter with the "
                "robotDebug.python setting." % (sys.executable, self.robot_error, _command(sys.executable)),
                show=True)
            return
        if int(self.robot_version.split(".")[0]) < 5:
            self.channel.fail(request, "Robot Framework 5.0 or newer is required, found %s."
                              % self.robot_version, show=True)
            return
        self.config = args
        self.debugger.enabled = not args.get("noDebug")
        self.debugger.show_log = args.get("showLogMessages", True)
        self.debugger.replaces_after_cursor = args.get("replacesAfterCursor", False)
        self.debugger.python.just_my_code = args.get("justMyCode", True)
        if args.get("stopOnEntry"):
            self.debugger.mode = "in"
        self.channel.respond(request)
        self.channel.event("initialized")

    def on_setBreakpoints(self, request, args):
        path = args["source"].get("path", "")
        self.channel.respond(request, {
            "breakpoints": self.debugger.breakpoints.set(path, args.get("breakpoints") or [])})

    def on_setExceptionBreakpoints(self, request, args):
        self.debugger.break_on = set(args.get("filters") or [])
        self.channel.respond(request)

    def on_configurationDone(self, request, args):
        self.channel.respond(request)
        self.ready.set()

    def on_threads(self, request, args):
        self.channel.respond(request, {"threads": [{"id": 1, "name": "Robot Framework"}]})

    def on_pause(self, request, args):
        self.debugger.mode = "pause"
        self.channel.respond(request)

    def on_terminate(self, request, args):
        """Stop gracefully: teardowns are run and log/report files are written."""
        self.channel.respond(request)
        self.debugger.enabled = False
        if not self.running:
            self.channel.event("terminated")
        elif not self.stopping:
            self.stopping = True
            if self.debugger.paused:
                self.debugger.requests.put(None)
            else:
                _thread.interrupt_main()

    def on_disconnect(self, request, args):
        self.channel.respond(request)
        self.disconnected.set()
        if self.running:
            os._exit(1)

    # Main thread

    def run(self):
        threading.Thread(target=self.serve, daemon=True).start()
        self.ready.wait()
        self.running = True
        code = self._run_robot()
        self.running = False
        self.channel.finish_output()
        self.channel.event("exited", exitCode=code)
        self.channel.event("terminated")
        self.disconnected.wait(5)
        atexit._run_exitfuncs()
        os._exit(code)  # Threads left behind by libraries must not keep us alive.

    def _run_robot(self):
        import robot

        config = self.config
        if self.debugger.enabled and not config.get("enforceTimeouts"):
            disable_timeouts()
        if self.debugger.enabled:
            install_retry(self.debugger)
        targets = config.get("target") or []
        args = ["--listener", "robot_debug.listener.DebugListener"]
        args += [str(arg) for arg in config.get("args") or []]
        targets = [targets] if isinstance(targets, str) else targets
        if config.get("testSelection"):
            args += ["--prerunmodifier", "robot_debug.selection.SelectTests"]
        if config.get("useInitFiles", True):
            targets = self._include_init_files(targets)
        args += targets
        print("Robot Framework %s, Python %s (%s)" % (
            self.robot_version, sys.version.split()[0], sys.executable))
        try:
            return robot.run_cli(args, exit=False)
        except SystemExit as err:  # --help, --version, or a forced stop
            return err.code if isinstance(err.code, int) else 0
        except KeyboardInterrupt:
            return 253

    def _include_init_files(self, targets):
        """Run files through their common folder, or a single file through its topmost
        parent folder that has an `__init__.robot`. Setups defined in those files are
        then run, once, and several files get one suite structure and one log."""
        version = tuple(int(part) for part in re.findall(r"\d+", self.robot_version)[:2])
        if version < (6, 1) or not targets or not all(map(os.path.isfile, targets)):
            return targets
        files = [os.path.abspath(target) for target in targets]
        if len(files) == 1:
            root = files[0]
        else:
            try:
                root = os.path.commonpath([os.path.dirname(file) for file in files])
            except ValueError:  # On different drives
                return targets
        if os.path.isfile(root) or has_init_file(root):
            while has_init_file(os.path.dirname(root)) and root != os.path.dirname(root):
                root = os.path.dirname(root)
        if os.path.isfile(root):
            return [root]
        return [arg for file in files for arg in ("--parseinclude", glob.escape(file))] + [root]


def has_init_file(folder):
    return os.path.isfile(os.path.join(folder, "__init__.robot"))


def disable_timeouts():
    """Test and keyword timeouts would expire while the user looks at a paused test."""
    from robot.running.timeouts import KeywordTimeout

    owner = next(cls for cls in KeywordTimeout.__mro__ if "start" in vars(cls))
    original = owner.start

    def start(self):
        original(self)
        if not self.error:
            setattr(self, "secs" if hasattr(self, "secs") else "timeout", 1000000)

    owner.start = start


def main():
    robot_debug.SESSION = Adapter()
    robot_debug.SESSION.run()
