"""Suggestions while typing in the Debug Console. Nothing here runs code of the user."""
import builtins
import inspect
import keyword as python_keywords
import os
import re

SEPARATOR = re.compile(r" {2,}|\t+")
ASSIGNMENT = re.compile(r"[$@&]\{.+\}\s?=?$")
OPEN_VARIABLE = re.compile(r"(?<!\\)(?:([$@&%])(?:\{[^{}]*)?|\$\w+)$")
PYTHON_NAME = re.compile(r"((?:[^\W\d]\w*\.)*)([^\W\d]\w*)?$")
INTERNAL = {"Reserved", "Easter"}
SUITE, RESOURCE, LIBRARY, BUILTIN = range(4)
# Keywords that take other keywords as arguments
RUNNERS = re.compile(r"(builtin\.)?(runkeyword.*|waituntilkeywordsucceeds|repeatkeyword)$")


def complete(text, column, line, frame, namespace, outer=(), replaces_after=False):
    """Suggestions for the cursor position. `column` starts at 1 and counts UTF-16 units.

    `outer`: names in the suite and global scopes, of which each includes the next.
    `replaces_after`: the editor can also replace text after the cursor.
    """
    lines = text.split("\n")
    encoded = lines[line - 1].encode("utf-16-le", "surrogatepass")
    before, after = (part.decode("utf-16-le", "surrogatepass")
                     for part in (encoded[:2 * (column - 1)], encoded[2 * (column - 1):]))
    if frame.python:
        typed, found = _python(before, frame.python)
    else:
        typed, found = _robot(before, frame.scope, namespace, outer)
    length = _units(typed)
    # The editor counts from the start of the text, not of the line.
    start = sum(_units(other) + 1 for other in lines[:line - 1]) + column - 1 - length
    if typed[:2] in ("${", "@{", "&{", "%{") and after.startswith("}"):  # Added by the editor
        if replaces_after:
            length += 1
        else:
            found = [dict(item, text=item["label"][:-1]) for item in found]
    return [dict(item, start=start, length=length, sortText="%05d" % index)
            for index, item in enumerate(found)]


def _units(text):
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def _robot(before, scope, namespace, outer):
    match = OPEN_VARIABLE.search(before)
    if match:
        return match.group(), _variables(match.group(), scope, outer)
    if not namespace:
        return "", []
    *cells, typed = SEPARATOR.split(before.lstrip())
    while cells and ASSIGNMENT.match(cells[0]):
        cells.pop(0)
    if not cells:
        return typed, _matching_keywords(typed, namespace)
    called = _normalize(cells[0])
    found = _named_arguments(called, cells[1:], typed, namespace)
    if typed and RUNNERS.match(called):
        found += _matching_keywords(typed, namespace)
    return typed, found


def _variables(typed, scope, outer):
    kind, name = typed[0], typed[1:].lstrip("{").lower()
    if kind == "%":
        values = {"%%{%s}" % key: value for key, value in os.environ.items()}
    else:
        values = scope.as_dict()
    found = []
    for key in sorted(values, key=lambda key: key[2:].lower()):
        # Lists and dictionaries can be used as scalars, and dictionaries as lists.
        if name in key[2:-1].lower() and (
                kind in "$%" or kind == key[0] or (kind == "@" and key[0] == "&")):
            label = kind + key[1:]
            found.append((not key[2:].lower().startswith(name),
                          sum(key in names for names in outer),
                          {"label": label, "type": "variable",
                           "detail": type(values[key]).__name__}))
    return [item for *_, item in sorted(found, key=lambda each: each[:2])]


def _normalize(name):
    return name.lower().replace(" ", "").replace("_", "")


def _keywords(namespace):
    """Yields (tier, owner, keyword). Names of an earlier tier hide those of later ones."""
    store = namespace._kw_store
    # The attributes are those of Robot Framework 7, and of older ones.
    suite = getattr(store, "suite_file", None) or getattr(store, "user_keywords", None)
    owners = [(SUITE, suite)]
    owners += [(RESOURCE, owner) for owner in store.resources.values()]
    owners += [(BUILTIN if owner.name == "BuiltIn" else LIBRARY, owner)
               for owner in store.libraries.values() if owner.name not in INTERNAL]
    for tier, owner in owners:
        keywords = getattr(owner, "keywords", None)
        for item in getattr(owner, "handlers", ()) if keywords is None else keywords:
            if item.name and (tier == SUITE or not getattr(item, "private", False)):
                yield tier, owner.name or "", item


def _specification(item):
    return getattr(item, "args", None) or getattr(item, "arguments", None)


def _signature(item):
    """Arguments without their types, which would leave no room for the names."""
    prefixes = {"VAR_POSITIONAL": "*", "VAR_NAMED": "**"}
    parts = []
    for argument in _specification(item) or ():
        if argument.name:
            default = "" if argument.default_repr is None else "=" + argument.default_repr
            parts.append(prefixes.get(str(argument.kind), "") + argument.name + default)
    return ", ".join(parts)


def _matching_keywords(typed, namespace):
    wanted = _normalize(typed)
    by_name = {}
    for tier, owner, item in _keywords(namespace):
        by_name.setdefault(_normalize(item.name), []).append((tier, owner, item))
    found = []
    for name, same in by_name.items():
        best = min(tier for tier, _, _ in same)
        unique = sum(tier == best for tier, _, _ in same) == 1
        for tier, owner, item in same:
            full = "%s.%s" % (owner, item.name)
            plain = unique and tier == best
            if plain and wanted in name:
                label = item.name
            elif tier != SUITE and wanted in _normalize(full) and ("." in typed or not plain):
                label = full
            else:
                continue
            arguments = _signature(item)
            detail = "  ".join(filter(None, [owner, arguments and "(%s)" % arguments]))
            found.append((not _normalize(label).startswith(wanted), tier, label.lower(),
                          {"label": label, "type": "function", "detail": detail}))
    return [item for *_, item in sorted(found, key=lambda each: each[:3])]


def _named_arguments(called, cells, typed, namespace):
    if "=" in typed:
        return []
    matches = [(tier, item) for tier, owner, item in _keywords(namespace)
               if called in (_normalize(item.name), _normalize("%s.%s" % (owner, item.name)))]
    if not matches:
        return []
    arguments = _specification(min(matches, key=lambda each: each[0])[1])
    names = [*getattr(arguments, "positional_or_named", ()),
             *getattr(arguments, "named_only", ())] if arguments else []
    used = {cell.partition("=")[0] for cell in cells if "=" in cell}
    names = [name.strip("${}") for name in names]
    return [{"label": name + "=", "type": "property", "detail": "argument"} for name in names
            if name not in used and name.lower().startswith(typed.lower())]


def _python(before, frame):
    path, typed = PYTHON_NAME.search(before).groups()
    typed = typed or ""
    if not path:
        if before[:len(before) - len(typed)].rstrip(" ").endswith("."):
            return typed, []  # An attribute of something that would have to be evaluated
        names = {**vars(builtins), **frame.f_globals, **frame.f_locals}
        extra = python_keywords.kwlist
    else:
        first, *rest = path[:-1].split(".")
        missing = object()
        value = missing
        for names in (frame.f_locals, frame.f_globals, vars(builtins)):
            if first in names:
                value = names[first]
                break
        for name in rest:
            value = _static(value, name, missing)
        if value is missing:
            return typed, []
        names, extra = _attributes(value), ()
    found = [{"label": name, "type": "variable",
              "detail": type(names[name]).__name__ if name in names else ""}
             for name in {*names, *extra}
             if name.lower().startswith(typed.lower())
             and (typed.startswith("_") or not name.startswith("_"))]
    return typed, sorted(found, key=lambda item: item["label"].lower())


def _static(value, name, missing):
    """An attribute, without running properties or `__getattr__`."""
    if value is missing:
        return missing
    found = inspect.getattr_static(value, name, missing)
    if inspect.ismodule(value) or inspect.isclass(found) or inspect.ismodule(found):
        return found
    return missing if hasattr(type(found), "__get__") else found


def _attributes(value):
    names = {}
    for part in (*reversed(type(value).__mro__),
                 *(reversed(value.__mro__) if inspect.isclass(value) else ())):
        names.update(vars(part))
    try:
        names.update(object.__getattribute__(value, "__dict__"))
    except AttributeError:
        pass
    return names
