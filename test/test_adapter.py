"""Drives the debug adapter over DAP, like an editor does.

Run with any Python that has Robot Framework installed: python test/test_adapter.py
"""
import json
import os
import queue
import re
import subprocess
import sys
import shutil
import tempfile
import threading
import time
import unittest

from robot.version import VERSION

HERE = os.path.dirname(os.path.abspath(__file__))
LAUNCH = os.path.join(HERE, "..", "python", "launch.py")
MAIN = os.path.join(HERE, "fixtures", "main.robot")
COMMON = os.path.join(HERE, "fixtures", "common.resource")


LIBRARY = os.path.join(HERE, "fixtures", "ShopLibrary.py")
SHOP = os.path.join(HERE, "fixtures", "shop.robot")
FAILING = os.path.join(HERE, "fixtures", "failing", "failures.robot")
SETUP = os.path.join(HERE, "fixtures", "failing", "setup.robot")
RETRY = os.path.join(HERE, "fixtures", "retry.robot")


def line_of(path, text):
    with open(path, encoding="utf-8") as file:
        return next(n for n, line in enumerate(file, 1) if text in line)


class Client:
    def __init__(self):
        self.process = subprocess.Popen([sys.executable, LAUNCH], cwd=os.path.dirname(MAIN),
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.DEVNULL)
        self.seq = 0
        self.responses = queue.Queue()
        self.events = queue.Queue()
        self.output = ""
        self.printed = []
        self.results = {}
        self.traces = {}
        self.ended = []
        self.log = None
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        stream = self.process.stdout
        while True:
            header = stream.readline()
            if not header:
                return
            stream.readline()
            message = json.loads(stream.read(int(header.split(b":")[1])))
            if message["type"] == "response":
                self.responses.put(message)
            elif message["event"] == "output":
                self.output += message["body"]["output"]
                self.printed.append(message["body"])
            elif message["event"] == "robotTestEnded":
                self.results[message["body"]["name"]] = message["body"]["status"]
                self.ended.append((os.path.basename(message["body"]["source"]),
                                   message["body"]["name"], message["body"]["status"]))
                self.traces[message["body"]["name"]] = [
                    (call["name"].split(".")[-1], os.path.normcase(call["source"]), call["line"])
                    for call in message["body"]["trace"]]
            elif message["event"] == "robotLogFile":
                self.log = message["body"]["path"]
            else:
                self.events.put(message)

    def request(self, command, check=True, **arguments):
        self.seq += 1
        data = json.dumps({"seq": self.seq, "type": "request", "command": command,
                           "arguments": arguments}).encode()
        self.process.stdin.write(b"Content-Length: %d\r\n\r\n" % len(data) + data)
        self.process.stdin.flush()
        response = self.responses.get(timeout=15)
        assert response["request_seq"] == self.seq, response
        if check:
            assert response["success"], response
            return response["body"]
        return response

    def wait(self, *names):
        while True:
            message = self.events.get(timeout=15)
            if message["event"] in names:
                return message["body"]
            assert message["event"] != "terminated", "Ended early:\n" + self.output


class AdapterTest(unittest.TestCase):
    def start(self, test, breakpoints=(), filters=("uncaught",), **config):
        self.outputdir = tempfile.mkdtemp()
        client = self.client = Client()
        self.addCleanup(client.process.stdout.close)
        self.addCleanup(client.process.stdin.close)
        self.addCleanup(client.process.wait)
        self.addCleanup(client.process.kill)
        client.request("initialize")
        client.request("launch", target=config.pop("target", MAIN), args=["--test", test, "-d", self.outputdir],
                       **config)
        client.wait("initialized")
        self.placed = []
        by_file = {}
        for path, spec in breakpoints:
            by_file.setdefault(path, []).append(spec if isinstance(spec, dict) else {"line": spec})
        for path, specs in by_file.items():
            self.placed += client.request("setBreakpoints", source={"path": path},
                                          breakpoints=specs)["breakpoints"]
        client.request("setExceptionBreakpoints", filters=list(filters))
        client.request("configurationDone")
        return client

    def stopped(self, reason=None):
        body = self.client.wait("stopped")
        if reason:
            self.assertEqual(body["reason"], reason)
        self.frames = self.client.request("stackTrace", threadId=1)["stackFrames"]
        return self.frames[0]["line"]

    def step(self, command):
        self.client.request(command, threadId=1)
        return self.stopped("step")

    def resume(self):
        self.client.request("continue", threadId=1)

    def finish(self, code=0):
        self.assertEqual(self.client.wait("exited")["exitCode"], code, self.client.output)
        self.client.wait("terminated")
        self.client.request("disconnect")
        self.client.process.wait(10)

    def evaluate(self, expression, context="watch", **extra):
        return self.client.request("evaluate", expression=expression, context=context,
                                   **extra)["result"]

    def variables(self, scope, frame=0):
        scopes = self.client.request("scopes", frameId=self.frames[frame]["id"])["scopes"]
        reference = next(s["variablesReference"] for s in scopes if s["name"] == scope)
        found = self.client.request("variables", variablesReference=reference)["variables"]
        return reference, {v["name"]: v for v in found}

    def test_step_through_keyword_in_other_file(self):
        call = line_of(MAIN, "Add One")
        self.start("Simple", [(MAIN, call + 1)])  # on the `...` continuation line
        self.assertEqual(self.placed[0]["line"], call)
        self.assertEqual(self.stopped("breakpoint"), call)
        self.assertEqual(self.step("stepIn"), line_of(COMMON, "Evaluate"))
        self.assertEqual([f["name"] for f in self.frames], ["Add One", "Simple"])
        self.assertEqual(self.frames[0]["source"]["name"], "common.resource")
        self.assertEqual(self.variables("Local")[1]["${number}"]["value"], "41")
        caller = self.variables("Local", frame=1)[1]
        self.assertEqual(caller["${x}"]["value"], "41")
        self.assertNotIn("${number}", caller)
        self.assertEqual(self.step("next"), line_of(COMMON, "RETURN"))
        self.assertEqual(self.step("stepOut"), line_of(MAIN, "Should Be Equal"))
        self.assertEqual(self.step("next"), line_of(MAIN, "Log    done"))
        self.resume()
        self.finish()
        self.assertEqual(self.client.results, {"Simple": "PASS"})

    def complete(self, text, after="", replaced=0, **extra):
        """Labels, after checking that they replace the end of `text`."""
        *_, last = lines = text.split("\n")
        units = [len(part.encode("utf-16-le")) // 2 for part in (text, last)]
        self.targets = self.client.request("completions", text=text + after, line=len(lines),
                                           column=units[1] + 1, **extra)["targets"]
        for target in self.targets:
            self.assertEqual(target["start"] + target["length"], units[0] + replaced)
        return [target["label"] for target in self.targets]

    def test_keyword_completion(self):
        self.start("Simple", [(MAIN, line_of(MAIN, "Should Be Equal"))])
        self.assertEqual(self.client.request("completions", text="Lo", column=3)["targets"], [])
        self.stopped()
        everything = self.complete("")
        self.assertEqual(everything[:2], ["Add One", "Failing Keyword"])  # Of the user first
        self.assertIn("Log To Console", everything)
        self.assertNotIn("None Shall Pass", everything)
        self.assertEqual(self.complete("add o")[0], "Add One")
        self.assertEqual(self.targets[0]["length"], 5)
        self.assertEqual(self.targets[0]["detail"], "common  (number)")
        self.assertEqual(self.complete("log")[0], "Log")
        self.assertIn("Log To Console", self.complete("to_con"))
        self.assertEqual(self.complete("${y} =    \U0001f600"), [])
        self.assertEqual(self.complete("${y} =    add")[0], "Add One")
        self.assertEqual(self.complete("Log    x\n  add")[0], "Add One")
        self.assertEqual(self.complete("builtin.log to")[0], "BuiltIn.Log To Console")
        self.assertEqual(self.complete("common.")[0], "common.Add One")
        self.assertEqual(self.complete("No such thing"), [])
        # Arguments
        self.assertIn("level=", self.complete("Log    hello    "))
        self.assertEqual(self.complete("Log    hello    lev"), ["level="])
        self.assertNotIn("level=", self.complete("Log    hello    level=INFO    "))
        self.assertEqual(self.complete("Log    add"), [])
        self.assertIn("Add One", self.complete("Run Keyword    add"))
        self.resume()
        self.finish()

    def test_variable_completion(self):
        self.start("Simple", [(MAIN, line_of(MAIN, "Should Be Equal")),
                              (COMMON, line_of(COMMON, "RETURN"))])
        self.stopped()
        inner = self.frames
        self.assertIn("${sum}", self.complete("Log    ${su"))
        self.assertNotIn("${result}", self.complete("$"))
        # In an outer frame: its variables, but no keywords, as they cannot be run there
        outer = {"frameId": inner[1]["id"]}
        self.assertNotIn("${sum}", self.complete("$", **outer))
        self.assertIn("${x}", self.complete("$", **outer))
        self.assertEqual(self.complete("log", **outer), [])
        self.resume()
        self.stopped()
        self.assertEqual(self.complete("Log    ${resu"), ["${result}"])
        self.assertNotIn("text", self.targets[0])
        self.assertEqual(self.targets[0]["detail"], "int")
        names = self.complete("$")
        expected = ["${result}", "${x}", "${PERSON}", "${SUITE VAR}", "${/}"]
        self.assertEqual([name for name in names if name in expected], expected)
        self.assertEqual(self.complete("Log    ${resu", after="}"), ["${result}"])
        self.assertEqual(self.targets[0]["text"], "${result")
        self.assertEqual(self.complete("$resu"), ["${result}"])
        self.assertEqual(self.complete("Log    a ${x} ${perso"), ["${PERSON}"])
        self.assertEqual(self.complete("Log Many    &{pers"), ["&{PERSON}"])
        self.assertNotIn("&{x}", self.complete("Log Many    &{"))
        self.assertIn("@{PERSON}", self.complete("Log Many    @{"))
        self.assertIn("%{PATH}", [label.upper() for label in self.complete("Log    %{pat")])
        self.assertEqual(self.complete("Log    \\${resu"), [])
        self.resume()
        self.finish()

    def test_completion_replaces_added_brace(self):
        self.start("Simple", [(MAIN, line_of(MAIN, "Should Be Equal"))], replacesAfterCursor=True)
        self.stopped()
        self.assertEqual(self.complete("Log    ${resu", "}    x", replaced=1), ["${result}"])
        self.assertNotIn("text", self.targets[0])
        self.assertEqual(self.complete("Log    ${resu", "    x}"), ["${result}"])
        self.assertEqual(self.complete("should be equal as i"), ["Should Be Equal As Integers"])
        self.assertTrue(self.targets[0]["detail"].startswith("BuiltIn  (first, second, msg=None"),
                        self.targets)
        self.resume()
        self.finish()

    def test_python_completion(self):
        self.start_shop((LIBRARY, line_of(LIBRARY, "total +=")))
        self.assertEqual(self.complete("pri"), ["price", "prices", "print"])
        self.assertEqual(self.targets[0]["detail"], "int")
        self.assertIn("total_price", self.complete("x = [total"))
        self.assertIn("count", self.complete("print(prices."))
        self.assertEqual(self.complete("price.bit_l"), ["bit_length"])
        self.assertEqual(self.targets[0]["length"], 5)
        self.assertIn("run_keyword", self.complete("BuiltIn.run"))
        self.assertEqual(self.complete("price.nope."), [])
        self.assertEqual(self.complete("total_price(1)."), [])
        self.client.request("setBreakpoints", source={"path": LIBRARY}, breakpoints=[])
        self.resume()
        self.finish()

    def library_info(self, name, *args):
        result = subprocess.run(
            [sys.executable, os.path.join(HERE, "..", "python", "library_info.py")],
            input=json.dumps({"name": name, "args": args, "searchPath": [
                os.path.join(HERE, "fixtures", "definitions")]}).encode(),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20)
        return json.loads(result.stdout.decode())

    def test_library_info(self):
        path = os.path.join(HERE, "fixtures", "definitions", "Library.py")
        for name in (path, "Library"):
            info = self.library_info(name)
            self.assertEqual(os.path.normcase(info["source"]), os.path.normcase(path))
            places = {item["name"]: item["line"] for item in info["keywords"]}
            self.assertEqual(places["Python Keyword"], line_of(path, "def python_keyword"))
            self.assertIn(places["Renamed In Python"], (line_of(path, "@keyword"),
                                                        line_of(path, "def other")))
        self.assertEqual(info["format"], "ROBOT")
        described = next(item for item in info["keywords"] if item["name"] == "Python Keyword")
        self.assertEqual(described["doc"], "Does *something*.")
        self.assertEqual(described["args"], [
            {"name": "value", "kind": "", "default": "None", "named": True}])
        # Arguments that cannot be used are left out.
        self.assertEqual(len(self.library_info("Library", "${unknown}")["keywords"]), 2)
        self.assertGreater(len(self.library_info("BuiltIn")["keywords"]), 90)
        self.assertIn("NoSuch", self.library_info("NoSuch")["error"])

    def test_warning_fixtures(self):
        """The lines marked in the fixtures for warnings are those that Robot finds wrong."""
        folder = os.path.join(HERE, "fixtures", "warnings")
        marked = []
        for name in ("tricky.robot", os.path.join("parts", "helpers.resource")):
            with open(os.path.join(folder, name), encoding="utf-8") as file:
                marked += [line for line in file if line.rstrip().endswith("# wrong")]
        # Used keywords only are checked by a dry run.
        temporary = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, temporary, True)
        suite = os.path.join(temporary, "all.robot")
        with open(os.path.join(folder, "tricky.robot"), encoding="utf-8") as file:
            text = file.read().replace("${CURDIR}", folder.replace(os.sep, "/"))
        text = text.replace("parts/helpers", folder.replace(os.sep, "/") + "/parts/helpers")
        text = text.replace("*** Keywords ***",
                            "Others\n    Own Keyword\n    Broken Helper\n\n*** Keywords ***")
        with open(suite, "w", encoding="utf-8") as file:
            file.write(text)
        result = subprocess.run(
            [sys.executable, "-m", "robot", "--dryrun", "--output", "NONE", "--log", "NONE",
             "--report", "NONE", suite], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=30)
        found = set(re.findall(r"No keyword with name '(.+?)' found", result.stdout.decode("utf-8")))
        found.discard("x")  # A dry run does not expand the list in `...    @{RETRY}    Log    x`.
        self.assertEqual(len(found), len(marked), found)
        for name in found:
            self.assertTrue(any(name in line for line in marked), name)

    def test_console_order(self):
        """Our messages come after Robot's output, and never start with a line break."""
        self.start("*", target=RETRY)
        for _ in range(4):
            self.stopped("exception")
            text = "".join(("@" if "source" in item else "") + item["output"]
                           for item in list(self.client.printed))
            self.assertRegex(text, r"(?m)^%s +\n@(INFO|FAIL)" % self.frames[-1]["name"])
            self.resume()
        self.assertNotIn("robot-debug-sync", self.client.output)

    def test_step_over_does_not_enter_keyword(self):
        self.start("Simple", [(MAIN, line_of(MAIN, "Add One"))])
        self.stopped()
        self.assertEqual(self.step("next"), line_of(MAIN, "Should Be Equal"))
        self.resume()
        self.finish()

    def test_variables_and_evaluation(self):
        self.start("Simple", [(MAIN, line_of(MAIN, "Should Be Equal"))])
        self.stopped()
        reference, local = self.variables("Local")
        self.assertEqual(local["${result}"]["value"], "42")
        suite = self.variables("Suite")[1]
        self.assertEqual(suite["${SUITE VAR}"]["value"], "'from suite'")
        children = self.client.request(
            "variables", variablesReference=suite["&{PERSON}"]["variablesReference"])["variables"]
        self.assertEqual(children[1]["evaluateName"], "${PERSON}[age]")
        self.assertIn("${TEMPDIR}", self.variables("Global")[1])
        self.assertEqual(self.evaluate("${PERSON}[age]"), "30")
        self.assertEqual(self.evaluate("$x + 1"), "42")
        self.assertEqual(self.evaluate("${x} > 100"), "False")
        self.assertFalse(self.client.request("evaluate", check=False, expression="${nope}",
                                             context="hover")["success"])
        # Keywords in the Debug Console
        self.assertEqual(self.evaluate("Log    hello ${x}", "repl"), "hello 41")
        self.assertEqual(self.evaluate("${y} =    Add One    ${1}", "repl"), "2")
        self.assertEqual(self.evaluate("${y}"), "2")
        failed = self.client.request("evaluate", check=False, context="repl",
                                     expression="Fail    console failure")
        self.assertIn("console failure", failed["message"])
        # Changing a variable changes the outcome of the test
        self.client.request("setVariable", variablesReference=reference, name="${result}",
                            value="${13}")
        self.resume()
        self.assertEqual(self.stopped("exception"), line_of(MAIN, "Should Be Equal"))
        self.resume()
        self.finish(1)

    def test_condition_hit_count_and_logpoint(self):
        line = line_of(MAIN, "round")
        self.start("Loop", [(MAIN, {"line": line, "condition": "${i} == 3"})])
        self.stopped("breakpoint")
        self.assertEqual(self.evaluate("${i}"), "3")
        self.client.request("setBreakpoints", source={"path": MAIN},
                            breakpoints=[{"line": line, "logMessage": "logpoint ${i}"}])
        self.resume()
        self.finish()
        self.assertIn("logpoint 4", self.client.output)
        self.start("Loop", [(MAIN, {"line": line, "hitCondition": "2"})])
        self.stopped("breakpoint")
        self.assertEqual(self.evaluate("${i}"), "1")

    def test_branch_that_is_not_run(self):
        self.start("Loop", [(MAIN, line_of(MAIN, "never")), (MAIN, line_of(MAIN, "otherwise"))])
        self.assertEqual(self.stopped("breakpoint"), line_of(MAIN, "otherwise"))
        self.resume()
        self.finish()

    def test_breakpoint_placement(self):
        self.start("Simple", [(MAIN, line_of(MAIN, "Simple")), (MAIN, line_of(MAIN, "Variables"))])
        self.assertEqual(self.placed[0]["line"], line_of(MAIN, "Set Variable"))
        self.assertFalse(self.placed[1]["verified"])

    def test_handled_failures_do_not_stop(self):
        self.start("Handled Failures")
        self.finish()

    def test_all_failures_filter(self):
        self.start("Handled Failures", filters=["all"])
        self.assertEqual(self.stopped("exception"), line_of(MAIN, "Ignore Error"))
        self.resume()
        self.assertEqual(self.stopped("exception"), line_of(MAIN, "Fail    caught"))
        self.resume()
        self.finish()

    def test_unhandled_failure_stops_once(self):
        self.start("Unhandled Failure")
        self.assertEqual(self.stopped("exception"), line_of(COMMON, "Broken"))
        info = self.client.request("exceptionInfo", threadId=1)
        self.assertEqual(info["description"], "Broken on purpose")
        self.resume()
        self.finish(1)

    def test_pausing_does_not_trigger_timeouts(self):
        self.start("Uses Timeout", [(MAIN, line_of(MAIN, "slow human"))])
        self.stopped()
        time.sleep(1.5)
        self.assertEqual(self.step("next"), line_of(MAIN, "nested"))
        self.resume()
        self.finish()

    def test_output_does_not_corrupt_protocol(self):
        self.start("Noisy")
        self.finish()
        self.assertIn("ünicode from python", self.client.output)
        self.assertIn("from child process", self.client.output)

    def test_run_without_debugging(self):
        self.start("Simple", [(MAIN, line_of(MAIN, "Add One"))], noDebug=True)
        self.finish()

    def test_stop_on_entry(self):
        self.start("Simple", stopOnEntry=True)
        self.assertEqual(self.stopped("step"), line_of(MAIN, "suite setup"))
        self.assertEqual(self.step("next"), line_of(MAIN, "Set Variable"))

    def test_stop_while_running_writes_reports(self):
        self.start("Long Running")
        time.sleep(2)
        self.client.request("terminate")
        self.finish(1)
        self.assertIn("teardown was run", self.client.output)
        self.assertTrue(os.path.exists(os.path.join(self.outputdir, "log.html")))

    def test_stop_while_paused(self):
        self.start("Simple", [(MAIN, line_of(MAIN, "Add One"))])
        self.stopped()
        self.client.request("terminate")
        self.finish(1)

    @unittest.skipIf(VERSION < "6.1", "Requires --parseinclude")
    def test_init_files_of_parent_folders_are_used(self):
        self.start("*", target=os.path.join(HERE, "fixtures", "nested", "child.robot"))
        self.finish()
        self.assertEqual(self.client.results, {"Child": "PASS"})  # not `Sibling`
        self.assertIn("from init file", self.client.output)

    def start_shop(self, *breakpoints, **config):
        self.start("*", breakpoints, target=SHOP, **config)
        return self.stopped("breakpoint")

    def names(self):
        return [frame["name"] for frame in self.frames]

    def test_step_into_python_keyword_and_back(self):
        self.start_shop((SHOP, line_of(SHOP, "Total Price    ")))
        self.assertEqual(self.step("stepIn"), line_of(LIBRARY, "total = 0"))
        self.assertEqual(self.names(), ["total_price", "Order"])
        local = self.variables("Locals")[1]
        self.assertEqual(local["prices"]["value"], "(10, 20)")
        self.assertEqual(self.step("next"), line_of(LIBRARY, "for price in"))
        self.assertEqual(self.step("next"), line_of(LIBRARY, "total += "))
        self.assertEqual(self.evaluate("price * 2"), "20")
        self.assertEqual(self.step("stepIn"), line_of(LIBRARY, "taxed ="))
        self.assertEqual(self.names(), ["_with_tax", "total_price", "Order"])
        self.assertEqual(self.step("next"), line_of(LIBRARY, "return taxed"))
        self.step("next")
        self.assertEqual(self.names(), ["total_price", "Order"])
        self.assertEqual(self.step("stepOut"), line_of(SHOP, "Should Be Equal"))
        self.assertEqual(self.names(), ["Order"])
        self.resume()
        self.finish()

    def test_step_over_python_keyword(self):
        self.start_shop((SHOP, line_of(SHOP, "Total Price    ")))
        self.assertEqual(self.step("next"), line_of(SHOP, "Should Be Equal"))
        self.resume()
        self.finish()

    def test_step_into_builtin_goes_to_next_keyword(self):
        self.start_shop((SHOP, line_of(SHOP, "Should Be Equal")))
        self.assertEqual(self.step("stepIn"), line_of(SHOP, "Checkout"))
        self.assertEqual(self.step("stepIn"), line_of(LIBRARY, "BuiltIn().run_keyword"))

    def test_python_breakpoint_condition_and_console(self):
        line = line_of(LIBRARY, "total += ")
        self.assertEqual(
            self.start_shop((LIBRARY, {"line": line, "condition": "price == 20"})), line)
        self.assertEqual(self.names(), ["total_price", "Order"])
        self.assertEqual(self.evaluate("len(prices)", "repl"), "2")
        self.assertEqual(self.evaluate("Log    ${TEST NAME}", "repl",
                                       frameId=self.frames[1]["id"]), "Order")
        if sys.version_info >= (3, 13):
            reference = self.variables("Locals")[0]
            self.client.request("setVariable", variablesReference=reference, name="total",
                                value="1000")
            self.assertEqual(self.evaluate("total"), "1000")
            self.resume()
            self.stopped("exception")
        self.client.request("terminate")
        self.finish(1)

    def test_python_breakpoint_on_def_and_robot_called_from_python(self):
        self.start_shop((LIBRARY, line_of(LIBRARY, "def checkout")),
                        (SHOP, line_of(SHOP, "Log    paid")))
        self.assertEqual(self.names(), ["checkout", "Order"])
        self.resume()
        self.assertEqual(self.stopped("breakpoint"), line_of(SHOP, "Log    paid"))
        self.assertEqual(self.names(), ["Pay", "checkout", "Order"])
        self.assertEqual(self.step("stepOut"), line_of(SHOP, "Log    end"))
        self.resume()
        self.finish()

    def calls(self, *expected):
        return [(name, os.path.normcase(path), line_of(path, text))
                for name, path, text in expected]

    def test_failures_are_located(self):
        for no_debug in (True, False):
            self.start("*", target=FAILING, filters=[], noDebug=no_debug)
            self.finish(2)
            self.assertEqual(self.client.traces["Handled Then Failed"], self.calls(
                ("Fail", COMMON, "Broken on purpose"),
                ("Failing Keyword", FAILING, "        Failing Keyword"),
                ("Outer", FAILING, "    Outer")))
            self.assertEqual(self.client.traces["Unmatched Except"], self.calls(
                ("Fail", FAILING, "Fail    unmatched")))
            self.assertEqual(os.path.normcase(self.client.log),
                             os.path.normcase(os.path.join(self.outputdir, "log.html")))
            self.assertTrue(os.path.exists(self.client.log))

    def test_failed_suite_setup_is_located(self):
        self.start("*", target=SETUP, filters=[])
        self.finish(1)
        self.assertEqual(self.client.traces["Never Run"], self.calls(
            ("Fail", SETUP, "Fail    setup"), ("Broken Setup", SETUP, "Suite Setup")))

    def test_passed_test_has_no_failure_location(self):
        self.start("Handled Failures")
        self.finish()
        self.assertEqual(self.client.traces, {"Handled Failures": []})

    def test_values_beside_the_code(self):
        self.start("Simple", [(MAIN, line_of(MAIN, "Should Be Equal"))])
        self.stopped()
        names = ["${x}", "${RESULT}", "${suite_var}", "${nope}", "${PERSON}"]
        values = self.client.request("robotValues", frameId=self.frames[0]["id"],
                                     names=names)["values"]
        self.assertEqual(set(values), set(names) - {"${nope}"})
        self.assertEqual([values[name] for name in names[:3]], ["41", "42", "'from suite'"])

    def shared(self, *path):
        return os.path.join(HERE, "fixtures", "shared", *path)

    def test_files_run_as_one_suite(self):
        first, second = self.shared("first.robot"), self.shared("deeper", "second.robot")
        self.start("*", target=[first, second])
        self.stopped("exception")
        self.resume()
        self.finish(1)
        self.assertEqual(sorted(self.client.ended), [
            ("first.robot", "Only In First [x]", "PASS"), ("first.robot", "Same Name", "FAIL"),
            ("second.robot", "Same Name", "PASS")])
        if VERSION >= "6.1":
            self.assertEqual(self.client.output.count("shared setup"), 1)
            self.assertEqual(self.client.output.count("shared teardown"), 1)

    def test_selected_tests_of_several_files(self):
        first, second = self.shared("first.robot"), self.shared("deeper", "second.robot")
        self.start("*", target=[first, second], testSelection={first: ["Only In First [x]"]})
        self.finish()
        self.assertEqual(sorted(self.client.ended), [
            ("first.robot", "Only In First [x]", "PASS"), ("second.robot", "Same Name", "PASS")])

    def test_selected_test_of_one_file(self):
        first = self.shared("first.robot")
        self.start("*", target=[first], testSelection={first: ["Only In First [x]"]})
        self.finish()
        self.assertEqual(self.client.ended, [("first.robot", "Only In First [x]", "PASS")])

    @unittest.skipIf(VERSION < "6.1", "Requires --parseinclude")
    def test_files_run_without_init_files(self):
        targets = [self.shared("first.robot"), self.shared("deeper", "second.robot")]
        self.start("*", target=targets, filters=[], useInitFiles=False)
        self.finish(1)
        self.assertEqual(len(self.client.ended), 3)
        self.assertNotIn("shared setup", self.client.output)

    def start_retry(self, test, **config):
        folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, folder, ignore_errors=True)
        self.path = shutil.copy(os.path.join(HERE, "fixtures", "retry.robot"), folder)
        self.start(test, target=self.path, **config)
        return self.stopped("exception")

    def edit(self, old, new):
        with open(self.path, encoding="utf-8") as file:
            text = file.read()
        self.assertEqual(text.count(old), 1)
        with open(self.path, "w", encoding="utf-8") as file:
            file.write(text.replace(old, new))

    def retry(self, check=True):
        return self.client.request("robotRetry", check)

    def finish_retried(self, retries=1):
        """The run has passed, also according to the files Robot has written."""
        from robot.api import ExecutionResult

        self.finish()
        result = ExecutionResult(os.path.join(self.outputdir, "output.xml"))
        self.assertEqual((result.statistics.total.passed, result.statistics.total.failed), (1, 0))
        warnings = [item.message for item in result.errors.messages]
        self.assertEqual(sum("was retried" in item for item in warnings), retries, warnings)
        self.assertTrue(os.path.exists(os.path.join(self.outputdir, "log.html")))
        return result.suite.tests[0]

    def test_retry_edited_keyword(self):
        self.assertEqual(self.start_retry("Assign"), line_of(self.path, "Evaluate    1 / 0"))
        self.edit("Evaluate    1 / 0", "Evaluate    40 + 2")
        self.retry()
        test = self.finish_retried()
        self.assertEqual([item.status for item in test.body], ["FAIL", "PASS", "PASS"])
        self.assertEqual(self.client.traces, {"Assign": []})

    def test_retry_misspelled_keyword_with_lines_added_above(self):
        self.start_retry("Misspelled")
        self.edit("    Lgo    hello", "    # comment\n    Log    new\n    Log    hello")
        self.retry()
        self.finish_retried()

    def test_retry_without_editing(self):
        line = self.start_retry("Needs Variable")
        self.retry()
        self.assertEqual(self.stopped("exception"), line)
        self.evaluate("${value} =    Set Variable    right", "repl")
        self.retry()
        self.finish_retried(retries=2)

    def test_fix_is_used_in_later_iterations(self):
        self.start_retry("Loop With Keyword")
        self.assertEqual(self.names(), ["Check Item", "Loop With Keyword"])
        self.edit("Should Be True    ${item} > 1", "Should Be True    ${item} > 0")
        self.retry()
        self.finish_retried()

    def test_retry_setup_and_teardown(self):
        self.start_retry("Fixtures")
        self.edit("Fail    in setup", "Log    fixed setup")
        self.retry()
        self.stopped("exception")
        self.edit("Fail    in teardown", "Log    fixed teardown")
        self.retry()
        test = self.finish_retried(retries=2)
        self.assertEqual((test.setup.status, test.teardown.status), ("PASS", "PASS"))

    def test_retry_nested_and_inline(self):
        self.start_retry("Nested")
        self.edit("Run Keyword    Fail    nested", "Run Keyword    Log    nested")
        self.retry()
        self.stopped("exception")
        self.edit("Fail    inline", "Log    inline")
        self.retry()
        self.finish_retried(retries=2)

    def test_retry_template(self):
        self.start_retry("Template")
        self.edit("    2    3", "    3    3")
        self.retry()
        self.finish_retried()

    def test_retry_handled_failure(self):
        self.start_retry("Handled", filters=["all"])
        self.edit("Ignore Error    Fail    ignored", "Ignore Error    Log    fixed")
        self.retry()
        self.finish_retried()

    def test_retry_then_give_up(self):
        self.start_retry("Loop With Keyword")
        self.edit("Should Be True    ${item} > 1", "Fail    still broken")
        self.retry()
        line = self.stopped("exception")
        self.assertEqual(self.client.request("exceptionInfo", threadId=1)["description"],
                         "still broken")
        self.resume()
        self.finish(1)
        trace = self.client.traces["Loop With Keyword"]
        self.assertEqual([(name, number) for name, _, number in trace][0], ("Fail", line))
        self.assertEqual(len(trace), 2)

    def test_retry_that_is_not_possible(self):
        self.start_retry("Assign")
        self.edit("    ${x} =    Evaluate    1 / 0\n", "")
        response = self.retry(check=False)
        self.assertFalse(response["success"])
        self.assertIn("was removed", response["message"])
        self.resume()  # Still paused
        self.finish(1)
        self.start("Simple", [(MAIN, line_of(MAIN, "Add One"))])
        self.stopped("breakpoint")
        self.assertIn("just failed", self.retry(check=False)["message"])

    def test_no_orphan_when_editor_disappears(self):
        self.start("Long Running")
        self.client.process.stdin.close()
        self.client.process.wait(10)


if __name__ == "__main__":
    unittest.main()
