'use strict';

const path = require('path');
const vscode = require('vscode');
const { parseSuite, escapePattern } = require('./parser');

const PATTERN = '**/*.robot';
const EXCLUDE = '**/{node_modules,.venv,venv,site-packages}/**';

/** Shows tests in the Testing view, with run and debug icons beside each test. */
function registerTestExplorer(context) {
  const controller = vscode.tests.createTestController('robotDebug', 'Robot Framework');
  context.subscriptions.push(controller);

  const initTags = new Map(); // folder -> suite tags of its __init__.robot
  const failed = new Map(); // test id -> file id

  function inheritedTags(uri) {
    const tags = [];
    for (let folder = path.dirname(uri.fsPath); initTags.has(folder); folder = path.dirname(folder)) {
      tags.unshift(...initTags.get(folder));
    }
    return tags;
  }

  function update(uri, text) {
    const id = uri.toString();
    if (isInit(uri)) {
      updateInit(uri, parseSuite(text).suiteTags);
      return;
    }
    const { tests } = parseSuite(text, inheritedTags(uri));
    if (!tests.length) {
      controller.items.delete(id);
      return;
    }
    let file = controller.items.get(id);
    if (!file) {
      file = controller.createTestItem(id, vscode.workspace.asRelativePath(uri), uri);
      controller.items.add(file);
    }
    file.children.replace(tests.map((test) => {
      const item = controller.createTestItem(`${id}::${test.name}`, test.name, uri);
      item.range = new vscode.Range(test.line, 0, test.endLine, 1000);
      item.tags = test.tags.map((tag) => new vscode.TestTag(tag.toLowerCase()));
      item.description = test.tags.join(', ');
      return item;
    }));
  }

  /** Tags of an `__init__.robot` also apply to the tests in its folder and below. */
  function updateInit(uri, tags) {
    const folder = path.dirname(uri.fsPath);
    const old = initTags.get(folder);
    if (tags) {
      initTags.set(folder, tags);
    } else {
      initTags.delete(folder);
    }
    if (String(old || '') !== String(tags || '')) {
      controller.items.forEach((file) => {
        if (file.uri.fsPath.startsWith(folder + path.sep)) {
          load(file.uri);
        }
      });
    }
  }

  function remove(uri) {
    if (isInit(uri)) {
      updateInit(uri, undefined);
    }
    controller.items.delete(uri.toString());
  }

  async function load(uri) {
    if (/[\\/](node_modules|\.venv|venv|site-packages)[\\/]/.test(uri.fsPath)) {
      return;
    }
    const open = vscode.workspace.textDocuments.find((item) => item.uri.toString() === uri.toString());
    try {
      update(uri, open ? open.getText()
        : Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8'));
    } catch {
      remove(uri);
    }
  }

  function loadDocument(document) {
    if (document.uri.scheme === 'file' && document.fileName.endsWith('.robot')) {
      update(document.uri, document.getText());
    }
  }

  async function discover() {
    const files = await vscode.workspace.findFiles(PATTERN, EXCLUDE);
    await Promise.all(files.filter(isInit).map(load));
    await Promise.all(files.filter((uri) => !isInit(uri)).map(load));
    vscode.workspace.textDocuments.forEach(loadDocument);
  }

  const watcher = vscode.workspace.createFileSystemWatcher(PATTERN);
  context.subscriptions.push(
    watcher,
    watcher.onDidCreate(load),
    watcher.onDidChange(load),
    watcher.onDidDelete(remove),
    vscode.workspace.onDidOpenTextDocument(loadDocument),
    vscode.workspace.onDidChangeTextDocument((event) => loadDocument(event.document)),
  );
  controller.refreshHandler = discover;

  function onResult(test, status) {
    if (status === 'FAIL') {
      failed.set(test.id, test.uri.toString());
    } else {
      failed.delete(test.id);
    }
    vscode.commands.executeCommand('setContext', 'robotDebug.hasFailedTests', failed.size > 0);
  }

  const profile = (label, kind, noDebug) => controller.createRunProfile(
    label, kind,
    (request, token) => runTests(controller, request, token, noDebug, onResult), true);
  const profiles = {
    run: profile('Run', vscode.TestRunProfileKind.Run, true),
    debug: profile('Debug', vscode.TestRunProfileKind.Debug, false),
  };

  const runItems = (items) => runTests(
    controller, new vscode.TestRunRequest(items, undefined, profiles.run), undefined, true, onResult);

  async function runFailed() {
    const items = [...failed].map(([id, file]) => {
      const parent = controller.items.get(file);
      return parent && parent.children.get(id);
    }).filter(Boolean);
    if (items.length) {
      await runItems(items);
    } else {
      vscode.window.showInformationMessage('No failed Robot Framework tests to run.');
    }
  }

  /** Asks for the tags, unless a key binding gives them as `args`. */
  async function runTag(tags) {
    await ready;
    const byTag = new Map();
    controller.items.forEach((file) => file.children.forEach((test) => test.tags.forEach(({ id }) => {
      byTag.set(id, [...(byTag.get(id) || []), test]);
    })));
    if (!byTag.size) {
      vscode.window.showInformationMessage('No tags were found in the .robot files.');
      return;
    }
    const choices = [...byTag].sort(([a], [b]) => a.localeCompare(b)).map(([label, tests]) => (
      { label, description: `${tests.length} ${tests.length === 1 ? 'test' : 'tests'}`, tests }));
    const picked = Array.isArray(tags)
      ? choices.filter(({ label }) => tags.some((tag) => tag.toLowerCase() === label))
      : await vscode.window.showQuickPick(choices, {
        canPickMany: true, placeHolder: 'Run tests that have any of these tags',
      });
    if (picked && picked.length) {
      await runItems([...new Set(picked.flatMap(({ tests }) => tests))]);
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('robotDebug.runFailed', runFailed),
    vscode.commands.registerCommand('robotDebug.runTag', runTag),
  );
  const ready = discover();
  return { controller, profiles, ready };
}

function isInit(uri) {
  return /^__init__\.robot$/i.test(path.basename(uri.fsPath));
}

async function runTests(controller, request, requestToken, noDebug, onResult) {
  const run = controller.createTestRun(request);
  const token = requestToken || run.token;
  try {
    for (const [file, tests] of selectTests(controller, request)) {
      if (token.isCancellationRequested) {
        break;
      }
      await runFile(run, file, tests, token, noDebug, onResult);
    }
  } finally {
    run.end();
  }
}

/** Selected tests by file: Map(file item -> test items). */
function selectTests(controller, request) {
  const selected = new Map();
  const excluded = new Set(request.exclude);
  const add = (file, test) => {
    if (!excluded.has(file) && !excluded.has(test)) {
      selected.set(file, (selected.get(file) || new Set()).add(test));
    }
  };
  for (const item of request.include || [...controller.items].map(([, file]) => file)) {
    if (item.parent) {
      add(item.parent, item);
    } else {
      item.children.forEach((test) => add(item, test));
    }
  }
  return selected;
}

let lastRunId = 0;

async function runFile(run, file, tests, token, noDebug, onResult) {
  const runId = ++lastRunId;
  const pending = new Set(tests);
  pending.forEach((test) => run.enqueued(test));
  const args = tests.size === file.children.size
    ? [] : [...tests].flatMap((test) => ['--test', escapePattern(test.label)]);

  let finished;
  const done = new Promise((resolve) => { finished = resolve; });
  const isOurs = (session) => session.configuration.testRunId === runId;
  const subscriptions = [
    vscode.debug.onDidStartDebugSession((session) => {
      if (isOurs(session)) {
        subscriptions.push(token.onCancellationRequested(() => vscode.debug.stopDebugging(session)));
      }
    }),
    vscode.debug.onDidReceiveDebugSessionCustomEvent(({ session, event, body }) => {
      const test = isOurs(session) && [...tests].find((item) => item.label === body.name);
      if (!test) {
        return;
      }
      if (event === 'robotTestStarted') {
        run.started(test);
      } else if (event === 'robotTestEnded') {
        pending.delete(test);
        report(run, test, body);
        onResult(test, body.status);
      }
    }),
    vscode.debug.onDidTerminateDebugSession((session) => isOurs(session) && finished()),
  ];
  try {
    const started = await vscode.debug.startDebugging(
      vscode.workspace.getWorkspaceFolder(file.uri),
      {
        type: 'robot-debug',
        request: 'launch',
        name: tests.size === 1 ? [...tests][0].label : file.label,
        target: file.uri.fsPath,
        args,
        testRunId: runId,
      },
      { noDebug },
    );
    if (started) {
      await done;
    }
  } finally {
    subscriptions.forEach((subscription) => subscription.dispose());
  }
  pending.forEach((test) => {
    if (token.isCancellationRequested) {
      run.skipped(test);
    } else {
      run.errored(test, new vscode.TestMessage('The test was not run. See the Debug Console.'));
    }
  });
}

function report(run, test, { status, message, elapsed, trace }) {
  if (status === 'PASS') {
    run.passed(test, elapsed);
  } else if (status === 'SKIP') {
    run.skipped(test);
  } else {
    run.failed(test, createFailure(test, message, trace), elapsed);
  }
}

/** The failure is shown on the line that failed, with the keyword calls that led there. */
function createFailure(test, message, trace = []) {
  const failure = new vscode.TestMessage(message || 'Failed');
  const calls = trace.filter(({ source, line }) => source && line).map(({ name, source, line }) => (
    { name, uri: vscode.Uri.file(source), position: new vscode.Position(line - 1, 0) }));
  failure.location = calls.length ? new vscode.Location(calls[0].uri, calls[0].position)
    : new vscode.Location(test.uri, test.range.start);
  if (calls.length > 1 && vscode.TestMessageStackFrame) { // VS Code 1.93 or newer
    failure.stackTrace = calls.map(
      ({ name, uri, position }) => new vscode.TestMessageStackFrame(name, uri, position));
  }
  return failure;
}

module.exports = { registerTestExplorer, createFailure };
