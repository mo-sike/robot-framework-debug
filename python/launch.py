"""Entry point: speaks the Debug Adapter Protocol on stdin/stdout and runs Robot Framework."""
import os
import sys

_here = os.path.dirname(os.path.abspath(__file__))
if sys.path and os.path.abspath(sys.path[0]) == _here:
    sys.path.pop(0)
# Same import behaviour as `python -m robot`: the working directory comes first.
# Our own folder goes last so it can never shadow the user's libraries.
sys.path.insert(0, os.getcwd())
sys.path.append(_here)

if __name__ == "__main__":
    from robot_debug.adapter import main

    main()
