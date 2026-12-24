"""Tells where the keywords of a library are. Reads a JSON request from stdin, writes to stdout."""
import json
import os
import sys


def describe(name, args):
    from robot.libdocpkg import LibraryDocumentation

    try:
        library = LibraryDocumentation("::".join([name, *args]))
    except Exception:
        if not args:
            raise
        # The arguments may use variables that have a value only when tests are run.
        library = LibraryDocumentation(name)
    return {"name": library.name, "source": path(library.source), "line": library.lineno,
            "keywords": [{"name": item.name, "source": path(item.source), "line": item.lineno}
                         for item in library.keywords]}


def path(source):
    return str(source) if source else None


def main():
    request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    # Libraries may print when they are imported: that must not get into the result.
    output = os.fdopen(os.dup(1), "wb")
    os.dup2(2, 1)
    here = os.path.dirname(os.path.abspath(__file__))
    # Same as when tests are run: --pythonpath, and the working directory
    sys.path[:] = [*request["searchPath"], os.getcwd(),
                   *(item for item in sys.path if os.path.abspath(item) != here)]
    try:
        result = describe(request["name"], request["args"])
    except BaseException as err:
        result = {"error": str(err) or type(err).__name__}
    output.write(json.dumps(result).encode("ascii"))
    output.flush()
    os._exit(0)  # Do not wait for threads that a library may have started.


if __name__ == "__main__":
    main()
