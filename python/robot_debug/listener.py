"""Robot Framework listener (API v2, supported by Robot Framework 4 to 7)."""
import robot_debug


class DebugListener:
    ROBOT_LISTENER_API_VERSION = 2

    def __init__(self):
        self._debugger = robot_debug.SESSION.debugger

    def start_suite(self, name, attrs):
        self._debugger.start_suite(name, attrs)

    def end_suite(self, name, attrs):
        self._debugger.end_suite()

    def start_test(self, name, attrs):
        self._debugger.start_test(name, attrs)

    def end_test(self, name, attrs):
        self._debugger.end_test(name, attrs)

    def start_keyword(self, name, attrs):
        self._debugger.start_keyword(name, attrs)

    def end_keyword(self, name, attrs):
        self._debugger.end_keyword(attrs)

    def log_message(self, message):
        self._debugger.log_message(message)

    def log_file(self, path):
        self._debugger.channel.event("robotLogFile", path=str(path))
