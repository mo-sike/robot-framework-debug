"""Presents Robot variables to the client while execution is paused."""
import sys
from collections.abc import Mapping, Sequence, Set

MAX_TEXT = 1000
MAX_CHILDREN = 1000


def render(value):
    try:
        text = repr(value)
    except Exception as err:
        text = "<repr failed: %s>" % err
    return text if len(text) <= MAX_TEXT else text[:MAX_TEXT] + "..."


def python_variables(scope, frame):
    values = dict(frame.f_locals if scope == "Locals" else frame.f_globals)
    return {name: value for name, value in values.items() if not name.startswith("__")}


class VariableView:
    def __init__(self, variables, frames):
        self._variables = variables
        self.frames = frames
        self._items = []  # variablesReference - 1 -> ("scope", ...) or ("value", ...)

    def _reference(self, *item):
        self._items.append(item)
        return len(self._items)

    def scopes(self, frame_id):
        frame = self.frames[frame_id - 1]
        if frame.python:
            return [{"name": name, "expensive": expensive,
                     "variablesReference": self._reference("python", name, frame.python)}
                    for name, expensive in [("Locals", False), ("Globals", True)]]
        scope = frame.scope
        # Without a test or keyword running, the frame's scope is the suite scope.
        names = [("Suite", "suite", False), ("Global", "global", False)]
        if scope is not self._variables._suite:
            names.insert(0, ("Local", "local", False))
        return [{"name": name, "expensive": expensive,
                 "variablesReference": self._reference("scope", kind, scope)}
                for name, kind, expensive in names]

    def _scope_variables(self, kind, scope):
        # Robot copies outer variables to inner scopes: show only the differences.
        glob = self._variables._global.as_dict()
        if kind == "global":
            return glob
        suite = self._variables._suite.as_dict()
        if kind == "suite":
            return self._difference(suite, glob)
        return self._difference(scope.as_dict(), suite)

    def _difference(self, inner, outer):
        missing = object()
        result = {}
        for name in inner:
            old, new = outer.get(name, missing), inner[name]
            if old is not new:
                try:
                    if type(old) is type(new) and bool(old == new):
                        continue
                except Exception:
                    pass
                result[name] = new
        return result

    def children(self, reference):
        kind, *data = self._items[reference - 1]
        if kind == "scope":
            found = self._scope_variables(*data)
            return [self._variable(name, found[name], "${%s}" % name[2:-1])
                    for name in sorted(found, key=str.lower)]
        if kind == "python":
            values = python_variables(*data)
            return [self._variable(name, values[name], evaluate_name=name)
                    for name in sorted(values, key=str.lower)]
        value, path = data
        children = [self._variable(name, child, path and expression and path + expression)
                    for name, child, expression in self._expand(value)]
        return children

    def _expand(self, value):
        if isinstance(value, Mapping):
            pairs = [(key if isinstance(key, str) else repr(key), item,
                      "[%s]" % key if isinstance(key, (str, int)) else None)
                     for key, item in list(value.items())[:MAX_CHILDREN]]
        elif isinstance(value, (Sequence, Set)):
            indexed = isinstance(value, Sequence)
            pairs = [("[%d]" % index, item, "[%d]" % index if indexed else None)
                     for index, item in zip(range(MAX_CHILDREN), value)]
        else:
            pairs = [(name, item, None) for name, item in vars(value).items()]
            return pairs
        if len(value) > MAX_CHILDREN:
            pairs.append(("...", "%d more items" % (len(value) - MAX_CHILDREN), None))
        return pairs

    def _is_expandable(self, value):
        if isinstance(value, (str, bytes, bytearray, type)):
            return False
        if isinstance(value, (Mapping, Sequence, Set)):
            return len(value) > 0
        return bool(getattr(value, "__dict__", None))

    def _variable(self, name, value, path=None, evaluate_name=None):
        body = {"name": name, "value": render(value), "type": type(value).__name__,
                "variablesReference":
                    self._reference("value", value, path) if self._is_expandable(value) else 0}
        if path or evaluate_name:
            body["evaluateName"] = path or evaluate_name
        return body

    def describe(self, value, path=None):
        body = self._variable("", value, path)
        body["result"] = body.pop("value")
        del body["name"]
        return body

    def python_frame(self, reference):
        kind, *data = self._items[reference - 1]
        return data[1] if kind == "python" else None

    def _assign_python(self, name, value, scope, frame):
        if scope == "Locals" and frame.f_locals is not frame.f_globals \
                and sys.version_info < (3, 13):
            raise RuntimeError("Changing Python locals requires Python 3.13 or newer.")
        (frame.f_locals if scope == "Locals" else frame.f_globals)[name] = value
        body = self._variable(name, value)
        del body["name"]
        return body

    def assign(self, reference, name, value):
        kind, *data = self._items[reference - 1]
        if kind == "python":
            return self._assign_python(name, value, *data)
        if kind != "scope":
            raise RuntimeError("Only whole variables can be changed. Use the Debug Console, "
                               "for example: Set To Dictionary    ${d}    key    value")
        scope_kind, scope = data
        if scope_kind == "local":
            scope[name] = value
        elif scope_kind == "suite":
            self._variables.set_suite(name, value)
        else:
            self._variables.set_global(name, value)
        body = self._variable(name, value)
        del body["name"]
        return body
