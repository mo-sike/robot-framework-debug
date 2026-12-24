"""Runs a failed keyword again, using the line as it is now in the edited file."""
import ast
import difflib
import os

FIXTURES = {"Setup", "Teardown", "SuiteSetup", "SuiteTeardown", "TestSetup", "TestTeardown"}


class Call:
    """A keyword being run by Robot. Differs from entries, which also include control
    structures and have only the information given to listeners."""

    def __init__(self, data, depth, parent_reported):
        self.data = data
        self.depth = depth  # Index of its entry
        self.parent_reported = parent_reported


def install(debugger):
    """Robot has no API for running a keyword again, but all versions run every keyword,
    setup and teardown with this method. The failed attempt stays in the log."""
    from robot.errors import ExecutionFailed
    from robot.running.bodyrunner import KeywordRunner

    original = KeywordRunner.run

    def run(self, data, *args, **kwargs):
        if not debugger.enabled or debugger.evaluating is not None or not self._run:
            return original(self, data, *args, **kwargs)
        context = self._context
        test_status = context.test.status if context.test else None
        call = debugger.start_call(data)
        try:
            while True:
                try:
                    value = original(self, data, *args, **kwargs)
                except ExecutionFailed:
                    if not debugger.take_retry(call, failed=True):
                        raise
                else:
                    if not debugger.take_retry(call, failed=False):
                        return value
                if context.test:
                    context.test.status = test_status
                if kwargs.get("name"):  # Setups and teardowns in Robot Framework 5 and 6
                    kwargs["name"] = context.variables.replace_string(data.name)
                elif args and hasattr(args[0], "body"):  # The result, in 7 and newer
                    args = (new_result(args[0]), *args[1:])
        finally:
            debugger.calls.remove(call)

    KeywordRunner.run = run


def new_result(result):
    if result.type == result.KEYWORD:
        return result.parent.body.create_keyword()
    # There can be only one setup and teardown.
    result.start_time = None
    result.message = ""
    result.body = []
    return result


class EditedFiles:
    def __init__(self):
        self._originals = {}

    def remember(self, path):
        """Called before running anything from the file."""
        if path not in self._originals:
            try:
                self._originals[path] = read(path)
            except (OSError, UnicodeError):
                self._originals[path] = None

    def update(self, data, path, line):
        """Change `data`, which was on `line` originally, to what the file has now."""
        old = self._originals.get(path)
        if not old or not line:
            return
        new = read(path)
        if new == old:
            return
        new_line = map_line(old.splitlines(), new.splitlines(), line)
        before = statements(path, old, line)
        after = statements(path, new, new_line) if new_line else []
        if not after or len(before) != len(after):
            raise RuntimeError("Cannot retry: the failed line was removed, or it no longer "
                               "calls a keyword.")
        index = 0
        if len(before) > 1:  # Inline IF with ELSE
            index = next((number for number, item in enumerate(before + after)
                          if item[1:3] == (data.name, tuple(data.args))), 0) % len(before)
        old_type, _, old_args, _ = before[index]
        new_type, name, args, assign = after[index]
        if (old_type == "TemplateArguments") != (new_type == "TemplateArguments"):
            raise RuntimeError("Cannot retry: the failed line has changed too much.")
        if new_type == "TemplateArguments":
            if args == old_args:
                return
            if len(data.args) != len(old_args):
                raise RuntimeError("Cannot retry: changes to data of templates with embedded "
                                   "arguments are not supported.")
            data.args = args
            return
        data.name, data.args = name, args
        if new_type == "KeywordCall":
            data.assign = assign


def read(path):
    with open(path, encoding="utf-8-sig") as file:
        return file.read()


def map_line(old, new, line):
    """Where line number `line` of `old` is in `new`, or None."""
    index = line - 1
    matcher = difflib.SequenceMatcher(None, old, new, autojunk=False)
    for kind, old_start, old_end, new_start, new_end in matcher.get_opcodes():
        if not old_start <= index < old_end:
            continue
        if kind == "delete":
            return None
        if new_end - new_start == old_end - old_start:
            return new_start + index - old_start + 1
        return 1 + max(range(new_start, new_end), key=lambda number: difflib.SequenceMatcher(
            None, old[index], new[number]).ratio())
    return None


def statements(path, text, line):
    """Keyword calls starting on the line: [(type, name, args, assign)]."""
    from robot.api import get_model, get_resource_model

    parse = get_resource_model if path.lower().endswith(".resource") else get_model
    # Same as when Robot itself parses files to be run.
    model = parse(text + "\n", curdir=os.path.dirname(path).replace("\\", "\\\\"))
    found = []
    for node in ast.walk(model):
        kind = type(node).__name__
        if getattr(node, "lineno", None) != line:
            continue
        if kind == "KeywordCall" and node.keyword:
            found.append((kind, node.keyword, tuple(node.args), tuple(node.assign)))
        elif kind in FIXTURES and node.name:
            found.append((kind, node.name, tuple(node.args), ()))
        elif kind == "TemplateArguments":
            found.append((kind, None, tuple(node.args), ()))
    return found
