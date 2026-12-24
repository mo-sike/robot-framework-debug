"""Execution control. Everything here runs on Robot's main thread unless noted."""
import inspect
import queue
import re
import signal

from .breakpoints import Breakpoints
from .completion import complete
from .pycode import PythonTracer
from .retry import Call, EditedFiles
from .variables import VariableView, render

# Keywords that handle the failure of the keyword they run.
CATCHING = {
    "runkeywordandignoreerror", "runkeywordandreturnstatus", "runkeywordandexpecterror",
    "runkeywordandwarnonfailure", "waituntilkeywordsucceeds",
}
VARIABLE = re.compile(r"[$@&%]\{.+\}(\[.*\])*$", re.DOTALL)
ASSIGNMENT = re.compile(r"([$@&]\{.+\})\s?=?$")


class Entry:
    """A running keyword or control structure."""

    def __init__(self, name, kind, source, line, scope, python_depth):
        self.name = name
        self.kind = kind
        self.source = source
        self.line = line
        self.scope = scope
        self.python_depth = python_depth  # Python frames below this keyword
        self.failure_reported = False
        self.failures = []  # Failures of the keywords run by this one


class Failure:
    """Where a keyword failed: calls from the innermost one outwards."""

    def __init__(self, trace, handled=False):
        self.trace = trace
        self.handled = handled  # by EXCEPT


class Frame:
    """A stack frame: Robot data with a variable scope, or Python code."""

    def __init__(self, name, scope=None, python=None):
        self.name = name
        self.scope = scope
        self.python = python
        self.source = python and python.f_code.co_filename
        self.line = python.f_lineno if python else 0


class Debugger:
    def __init__(self, channel):
        self.channel = channel
        self.breakpoints = Breakpoints()
        self.requests = queue.Queue()  # Requests answered while paused.
        self.python = PythonTracer(self)
        self.enabled = True
        self.show_log = True
        self.replaces_after_cursor = False  # When the client accepts a suggestion
        self.paused = False
        self.break_on = {"uncaught"}
        self.mode = "run"  # run, in, over or out; `pause` when a stop is requested
        self.step_depth = 0
        self.entries = []
        self.suites = []
        self.test = None
        self.failure = ""
        self.failures = []  # Of the running test, outside other keywords
        self.suite_failures = []  # One list per running suite, from its setup
        self.calls = []
        self.files = EditedFiles()
        self.retry_target = None  # The call that can be retried while paused
        self.retry = None  # The call to be retried, until it has ended
        self.evaluating = None  # Log messages collected while a console keyword runs.
        self.view = None

    # Listener events

    def start_suite(self, name, attrs):
        self.suites.append((attrs.get("longname") or name, attrs.get("source")))
        self.suite_failures.append([])
        self.python.sync()

    def end_suite(self):
        self.suites.pop()
        self.suite_failures.pop()

    def start_test(self, name, attrs):
        self.test = (name, attrs.get("source"), attrs.get("lineno"))
        self.failures = []
        self.channel.event("robotTestStarted", **self._test_info(name, attrs))

    def end_test(self, name, attrs):
        trace = []
        if attrs["status"] == "FAIL":
            # Without a failure of its own, the test failed because of a suite setup.
            trace = next(filter(None, map(first_failure, [self.failures, *self.suite_failures])),
                         [])
        self.channel.event("robotTestEnded", status=attrs["status"], trace=trace,
                           message=attrs.get("message", ""),
                           elapsed=attrs.get("elapsedtime", 0),
                           **self._test_info(name, attrs))
        self.test = None

    def _test_info(self, name, attrs):
        return {"name": name, "source": attrs.get("source") or self.suites[-1][1],
                "line": attrs.get("lineno")}

    def start_keyword(self, name, attrs):
        if self.evaluating is not None:
            return
        parent = self.entries[-1] if self.entries else None
        source, line = attrs.get("source"), attrs.get("lineno")
        if not source or not line:
            # Keywords run by e.g. `Run Keyword` have no position of their own.
            source, line = (parent.source, parent.line) if parent else (self._base()[1], 0)
        entry = Entry(attrs.get("kwname") or name, attrs.get("type", ""), str(source or ""),
                      line, self._context().variables.current, len(self.python.stack()))
        self.entries.append(entry)
        self.python.sync()
        if self.enabled and entry.source.lower().endswith((".robot", ".resource")):
            self.files.remember(entry.source)
        if not self.enabled or attrs.get("status") == "NOT RUN":
            return
        if parent and (parent.source, parent.line) == (entry.source, entry.line):
            return  # Same statement; we already had the chance to stop on it.
        reason = self._stop_reason(entry)
        if reason:
            self.pause(reason)

    def end_keyword(self, attrs):
        if self.evaluating is not None:
            return
        entry = self.entries[-1]
        if attrs.get("status") == "FAIL":
            self._record_failure(entry)
        if self.enabled and attrs.get("status") == "FAIL" and not self.retry:
            if not entry.failure_reported and self._should_break_on_failure(entry):
                entry.failure_reported = True
                self._pause_on_failure(entry)
            if entry.failure_reported and len(self.entries) > 1:
                self.entries[-2].failure_reported = True
        self.entries.pop()

    def _record_failure(self, entry):
        trace = list(first_failure(entry.failures))
        call = {"name": entry.name, "source": entry.source, "line": entry.line}
        is_keyword = entry.kind in ("KEYWORD", "SETUP", "TEARDOWN")
        if not trace or is_keyword and (trace[-1]["source"], trace[-1]["line"]) != (
                entry.source, entry.line):
            trace.append(call)
        self._failures_in(self.entries[:-1]).append(
            Failure(trace, entry.kind == "TRY" and self._catches(entry)))

    def _failures_in(self, entries):
        if entries:
            return entries[-1].failures
        return self.failures if self.test else self.suite_failures[-1]

    # Retrying failed keywords

    def start_call(self, data):
        parent = self.entries[-1] if self.entries else None
        call = Call(data, len(self.entries), parent and parent.failure_reported)
        self.calls.append(call)
        return call

    def _pause_on_failure(self, entry):
        # Retry the whole statement: for `Run Keyword    Fail`, that is `Run Keyword`.
        first = len(self.entries) - 1
        while first and (self.entries[first - 1].source, self.entries[first - 1].line) == (
                entry.source, entry.line):
            first -= 1
        self.retry_target = next((call for call in self.calls if call.depth >= first), None)
        self.channel.event("robotRetry", available=bool(self.retry_target))
        self.pause("exception", self.failure or "Keyword '%s' failed." % entry.name)
        self.retry_target = None
        self.channel.event("robotRetry", available=False)

    def on_robotRetry(self, args):
        call = self.retry_target
        if not call:
            raise RuntimeError("Only a keyword that has just failed can be retried.")
        entry = self.entries[call.depth]
        self.files.update(call.data, entry.source, entry.line)
        self.retry = call
        self._resume("run")
        self.channel.event("continued", threadId=1, allThreadsContinued=True)

    def take_retry(self, call, failed):
        """Called when a keyword has ended. Returns whether to run it again."""
        if self.retry is not call:
            return False
        from robot.output import LOGGER

        self.retry = None
        if failed:
            self._failures_in(self.entries).pop()
        if self.entries:
            self.entries[-1].failure_reported = call.parent_reported
        # Shown at the top of log.html: the test may pass only because of this.
        LOGGER.warn("Failed keyword '%s' was retried in the debugger." % call.data.name)
        return True

    def log_message(self, message):
        text, level = message["message"], message["level"]
        if self.evaluating is not None:
            if level in ("INFO", "WARN", "ERROR", "FAIL"):
                self.evaluating.append(text)
            return
        if level == "FAIL":
            self.failure = text
        if self.show_log and level in ("INFO", "WARN", "ERROR", "FAIL"):
            self._console("%-5s %s" % (level, text[:4000]),
                          "stderr" if level in ("ERROR", "FAIL") else "console")

    # Deciding when to stop

    def _stop_reason(self, entry):
        if self.retry:
            return None
        point = self.breakpoints.get(entry.source, entry.line)
        if point and self._breakpoint_hit(point):
            return "breakpoint"
        if self.mode == "run":
            return None
        if self.mode == "pause":
            return "pause"
        depth = self._depth()
        if (self.mode == "in"
                or self.mode == "over" and depth <= self.step_depth
                or self.mode == "out" and depth < self.step_depth):
            return "step"
        return None

    def python_stop_reason(self, path, frame, step):
        point = self.breakpoints.get(path, frame.f_lineno)
        if point and self._breakpoint_hit(point, frame):
            return "breakpoint"
        return "step" if step else None

    def _breakpoint_hit(self, point, frame=None):
        try:
            if point.condition and not (evaluate_python(point.condition, frame) if frame
                                        else self._evaluate_expression(point.condition)):
                return False
            if not point.hit_count_matches():
                return False
        except Exception as err:
            self._console("Breakpoint condition failed, stopping: %s" % err, "stderr")
            return True
        if point.log_message:
            if frame:
                self._console(format_message(point.log_message, frame))
            else:
                variables = self._context().variables
                self._console(variables.replace_string(point.log_message, ignore_errors=True))
            return False
        return True

    def _should_break_on_failure(self, entry):
        if "all" in self.break_on:
            return True
        if "uncaught" not in self.break_on or any(map(self._catches, self.entries[:-1])):
            return False
        # A TRY branch itself ends as failed also when an EXCEPT handles the failure.
        return not (entry.kind == "TRY" and self._catches(entry))

    def _catches(self, entry):
        if entry.kind == "TRY":
            return self.breakpoints.try_catches(entry.source, entry.line)
        name = entry.name.rsplit(".", 1)[-1]
        return name.replace(" ", "").replace("_", "").lower() in CATCHING

    # Paused state

    def pause(self, reason, text=None):
        self.mode = "run"
        self.view = VariableView(self._context().variables, self.frames())
        while not self.requests.empty():  # Sent just as execution last resumed.
            self.channel.fail(self.requests.get_nowait(), "Execution is not paused.")
        self.paused = True
        body = {"reason": reason, "threadId": 1, "allThreadsStopped": True}
        if text:
            body.update(description="Paused on failure", text=text)
        self.channel.sync_output()
        self.channel.event("stopped", **body)
        while self.paused:
            request = self.requests.get()
            if request is None:  # Stop requested by the reader thread.
                self.paused = False
                self._request_stop()
                break
            try:
                body = getattr(self, "on_" + request["command"])(request.get("arguments") or {})
            except Exception as err:
                self.channel.fail(request, str(err) or type(err).__name__)
            else:
                self.channel.respond(request, body)
        self.view = None
        self.python.sync()

    def _request_stop(self):
        from robot.errors import ExecutionFailed
        from robot.running.signalhandler import STOP_SIGNAL_MONITOR

        try:
            STOP_SIGNAL_MONITOR(signal.SIGINT, None)
        except ExecutionFailed:
            pass  # Robot has noted the signal and stops at the next keyword.

    def _resume(self, mode):
        self.step_depth = self._depth()
        stepping = mode in ("over", "out")
        self.python.step_frame = self.view.frames[-1].python if stepping else None
        self.mode = mode
        self.paused = False

    def on_continue(self, args):
        self._resume("run")
        return {"allThreadsContinued": True}

    def on_next(self, args):
        self._resume("over")

    def on_stepIn(self, args):
        self._resume("in")

    def on_stepOut(self, args):
        self._resume("out")

    def on_exceptionInfo(self, args):
        return {"exceptionId": "Keyword failed", "description": self.failure,
                "breakMode": "unhandled"}

    def _base(self):
        """Name, source and line of the running test, or of the suite outside tests."""
        return self.test or (self.suites[-1][0], self.suites[-1][1], 1)

    def frames(self):
        """Outermost first. Every user keyword has its own variable scope, so a
        new scope means a new frame; the entry that opened it names the frame."""
        name = self._base()[0]
        frames, current = [], None
        python = [Frame(frame.f_code.co_name, python=frame) for frame in self.python.stack()]
        added = 0
        for entry in self.entries:
            frames.extend(python[added:entry.python_depth])
            added = max(added, entry.python_depth)
            if not current or current.scope is not entry.scope:
                current = Frame(name, entry.scope)
                frames.append(current)
            current.source, current.line = entry.source, entry.line
            name = entry.name
        return frames + python[added:]

    def _depth(self):
        """Number of Robot frames."""
        depth, scope = 0, None
        for entry in self.entries:
            if entry.scope is not scope:
                depth, scope = depth + 1, entry.scope
        return depth

    def on_stackTrace(self, args):
        frames = [
            {"id": index, "name": frame.name, "line": frame.line, "column": 1,
             "source": {"name": re.split(r"[\\/]", frame.source)[-1], "path": frame.source}}
            for index, frame in enumerate(self.view.frames, 1)
        ]
        frames.reverse()
        start = args.get("startFrame") or 0
        end = start + args["levels"] if args.get("levels") else None
        return {"stackFrames": frames[start:end], "totalFrames": len(frames)}

    def on_scopes(self, args):
        return {"scopes": self.view.scopes(args["frameId"])}

    def on_variables(self, args):
        return {"variables": self.view.children(args["variablesReference"])}

    def on_setVariable(self, args):
        reference, name, text = args["variablesReference"], args["name"], args["value"]
        frame = self.view.python_frame(reference)
        if frame:
            value = evaluate_python(text, frame)
        else:
            value = self._context().variables.replace_scalar(text)
        return self.view.assign(reference, name, value)

    def on_robotValues(self, args):
        """Values shown beside the code. Unlike `evaluate`, this only looks up existing
        variables, so showing them never runs any code of the user."""
        scope = self.view.frames[args["frameId"] - 1].scope
        found = scope.as_dict(decoration=False) if scope else {}
        return {"values": {name: render(found[name[2:-1]]) for name in args["names"]
                           if name[2:-1] in found}}

    # Evaluation

    def on_evaluate(self, args):
        text = args["expression"].strip()
        frame_id = args.get("frameId") or len(self.view.frames)
        frame = self.view.frames[frame_id - 1]
        if frame.python:
            return self.view.describe(
                evaluate_python(text, frame.python, args.get("context") == "repl"))
        scope = frame.scope
        if VARIABLE.match(text) and not re.search(r"\s{2,}|\t", text):
            return self.view.describe(scope.replace_scalar(text), text)
        if args.get("context") == "repl":
            if scope is not self._context().variables.current:
                raise RuntimeError("Keywords can only be run in the topmost stack frame.")
            return self._run_keyword(text)
        return self.view.describe(self._evaluate_expression(text, scope))

    def on_completions(self, args):
        frame = self.view.frames[(args.get("frameId") or len(self.view.frames)) - 1]
        # Keywords can only be run in the topmost frame.
        variables = self._context().variables
        top = frame.scope is variables.current
        return {"targets": complete(
            args["text"], args["column"], args.get("line") or 1, frame,
            self._context().namespace if top else None,
            [variables._suite.as_dict(), variables._global.as_dict()], self.replaces_after_cursor)}

    def _evaluate_expression(self, expression, scope=None):
        """Same semantics as conditions of Robot's IF: `$x > 1` or `${x} > 1`."""
        from robot.variables.evaluation import evaluate_expression

        scope = scope or self._context().variables.current
        value = scope.replace_scalar(expression)
        if not isinstance(value, str):
            return value
        # Robot Framework 5 and early 6 expect the underlying store.
        wants_store = "variable_store" in inspect.signature(evaluate_expression).parameters
        return evaluate_expression(value, scope.store if wants_store else scope)

    def _run_keyword(self, text):
        from robot.libraries.BuiltIn import BuiltIn

        tokens = [token for token in re.split(r" {2,}|\t+", text) if token]
        targets = []
        while len(tokens) > 1 and ASSIGNMENT.match(tokens[0]):
            targets.append(ASSIGNMENT.match(tokens.pop(0)).group(1))
        self.evaluating = messages = []
        allow_nested_listener_calls()
        try:
            result = BuiltIn().run_keyword(*tokens)
        finally:
            self.evaluating = None
        if len(targets) == 1:
            self._context().variables.current[targets[0]] = result
        elif targets:
            values = list(result)
            if len(values) != len(targets):
                raise ValueError("Cannot assign %d values to %d variables."
                                 % (len(values), len(targets)))
            for target, value in zip(targets, values):
                self._context().variables.current[target] = value
        if targets:
            self.channel.event("invalidated", areas=["variables"])
        if messages and result is None:
            return {"result": "\n".join(messages), "variablesReference": 0}
        return self.view.describe(result)

    # Helpers

    def _context(self):
        from robot.running.context import EXECUTION_CONTEXTS

        return EXECUTION_CONTEXTS.current

    def _console(self, text, category="console"):
        body = {}
        if self.entries and self.entries[-1].source:
            body.update(source={"path": self.entries[-1].source}, line=self.entries[-1].line)
        self.channel.print(text, category, **body)




def first_failure(failures):
    """Trace of the failure that matters: a later one is usually from a teardown."""
    if not failures:
        return []
    return next((item for item in failures if not item.handled), failures[-1]).trace


def evaluate_python(text, frame, allow_statement=False):
    try:
        code = compile(text, "<debugger>", "eval")
    except SyntaxError:
        if not allow_statement:
            raise
        code = compile(text, "<debugger>", "exec")
    return eval(code, frame.f_globals, frame.f_locals)


def format_message(message, frame):
    """Replace `{expression}` parts, the usual logpoint syntax for Python."""
    def replace(match):
        try:
            return str(evaluate_python(match.group(1), frame))
        except Exception as err:
            return "<%s>" % err

    return re.sub(r"\{(.+?)\}", replace, message)


def allow_nested_listener_calls():
    """Robot Framework 5 and 6 mute listeners while a listener method is running,
    which would hide the log messages of keywords run in the Debug Console."""
    try:
        from robot.output.listenermethods import ListenerMethod
    except ImportError:
        return
    ListenerMethod.called = False
