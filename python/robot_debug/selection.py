"""Keeps only the tests chosen in the editor."""
from robot.api import SuiteVisitor

import robot_debug

from .breakpoints import normalize


class SelectTests(SuiteVisitor):
    """`--test` cannot tell apart tests with the same name in different files."""

    def __init__(self):
        chosen = robot_debug.SESSION.config["testSelection"]
        self._names = {normalize(path): set(names) for path, names in chosen.items()}

    def start_suite(self, suite):
        names = self._names.get(normalize(suite.source)) if suite.source else None
        if names is not None:
            suite.tests = [test for test in suite.tests if test.name in names]

    def end_suite(self, suite):
        suite.suites = [child for child in suite.suites if child.test_count]

    def visit_test(self, test):
        pass
