"""Breakpoint storage, and mapping of editor lines to lines Robot can stop on."""
import ast
import dis
import os
import tokenize

EXECUTABLE = {
    "KeywordCall", "TemplateArguments", "IfHeader", "InlineIfHeader", "ElseIfHeader",
    "ElseHeader", "ForHeader", "WhileHeader", "TryHeader", "ExceptHeader", "FinallyHeader",
    "GroupHeader", "Var", "Return", "ReturnStatement", "Break", "Continue", "Setup",
    "Teardown", "SuiteSetup", "SuiteTeardown", "TestSetup", "TestTeardown",
}


def normalize(path):
    return os.path.normcase(os.path.abspath(str(path)))


class FileMap:
    """Executable statements and TRY blocks of one .robot/.resource file."""

    def __init__(self, path):
        from robot.api import get_model, get_resource_model

        resource = path.lower().endswith(".resource")
        model = (get_resource_model if resource else get_model)(path)
        self.statements = []  # (first line, last line)
        self.blocks = []  # (first line, last line) of tests and user keywords
        self.catching = set()  # lines of TRY headers that have EXCEPT branches
        for node in ast.walk(model):
            name = type(node).__name__
            if name in EXECUTABLE:
                self.statements.append((node.lineno, node.end_lineno))
            elif name in ("TestCase", "Keyword"):
                self.blocks.append((node.lineno, node.end_lineno))
            elif name == "Try" and self._has_except(node):
                self.catching.add(node.lineno)
        self.statements.sort()

    def _has_except(self, node):
        while node:
            if type(node.header).__name__ == "ExceptHeader":
                return True
            node = node.next
        return False

    def resolve(self, line):
        """Return the line where execution can stop for `line`, or None."""
        containing = [start for start, end in self.statements if start <= line <= end]
        if containing:
            return containing[-1]
        for first, last in self.blocks:
            if first <= line <= last:
                return next((s for s, _ in self.statements if line < s <= last), None)
        return None


class PythonFileMap:
    def __init__(self, path):
        with tokenize.open(path) as file:
            source = file.read()
        self.lines = sorted(self._executable(compile(source, path, "exec")))
        self.headers = []  # (first line, last line, first line of the body) of functions
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                first = min([node.lineno] + [item.lineno for item in node.decorator_list])
                self.headers.append((first, node.body[0].lineno - 1, node.body[0].lineno))

    def _executable(self, code):
        lines = {line for _, line in dis.findlinestarts(code) if line}
        for const in code.co_consts:
            if hasattr(const, "co_code"):
                lines |= self._executable(const)
        return lines

    def resolve(self, line):
        # `def` lines are executed on import. Stopping when called is more useful.
        for first, last, body in self.headers:
            if first <= line <= last:
                line = body
        return next((item for item in self.lines if item >= line), None)


class Breakpoint:
    def __init__(self, spec):
        self.condition = (spec.get("condition") or "").strip()
        self.hit_condition = (spec.get("hitCondition") or "").strip()
        self.log_message = spec.get("logMessage") or ""
        self.hits = 0

    def hit_count_matches(self):
        """Supports `5`, `>5`, `>=5`, `<5`, `<=5`, `==5` and `%5`."""
        self.hits += 1
        text = self.hit_condition
        if not text:
            return True
        operator = text.rstrip("0123456789 ").strip()
        number = int(text[len(operator):].strip())
        checks = {
            "": self.hits == number, "=": self.hits == number, "==": self.hits == number,
            ">": self.hits > number, ">=": self.hits >= number,
            "<": self.hits < number, "<=": self.hits <= number,
            "%": number > 0 and self.hits % number == 0,
        }
        if operator not in checks:
            raise ValueError("Invalid hit count '%s'" % text)
        return checks[operator]


class Breakpoints:
    def __init__(self):
        self._by_file = {}
        self._maps = {}
        self.has_python = False

    def _map(self, path):
        key = normalize(path)
        if key not in self._maps:
            extension = os.path.splitext(key)[1]
            if extension not in (".robot", ".resource", ".py"):
                raise ValueError("only .robot, .resource and .py files are supported")
            self._maps[key] = (PythonFileMap if extension == ".py" else FileMap)(path)
        return self._maps[key]

    def set(self, path, specs):
        self._maps.pop(normalize(path), None)  # The file may have been edited.
        active, reply = {}, []
        for spec in specs:
            try:
                line = self._map(path).resolve(spec["line"])
            except Exception as err:
                reply.append({"verified": False, "message": "Cannot set breakpoint: %s" % err})
                continue
            if line is None:
                reply.append({"verified": False, "line": spec["line"],
                              "message": "Nothing is executed on this line."})
                continue
            active[line] = Breakpoint(spec)
            reply.append({"verified": True, "line": line})
        self._by_file[normalize(path)] = active  # One assignment: safe across threads.
        self.has_python = any(points and name.endswith(".py")
                              for name, points in list(self._by_file.items()))
        return reply

    def get(self, path, line):
        return self._by_file.get(normalize(path), {}).get(line) if self._by_file else None

    def has(self, normalized_path):
        return bool(self._by_file.get(normalized_path))

    def try_catches(self, path, line):
        try:
            return line in self._map(path).catching
        except Exception:
            return True
