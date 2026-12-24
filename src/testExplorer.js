'use strict';

const path = require('path');
const vscode = require('vscode');
const { parseSuite } = require('./parser');

const PATTERN = '**/*.robot';
const EXCLUDE = '**/{node_modules,.venv,venv,site-packages}/**';

/** Shows tests in the Testing view, with run and debug icons beside each test. */
function registerTestExplorer(context) {
  const controller = vscode.tests.createTestController('robotDebug', 'Robot Framework');
  context.subscriptions.push(controller);

  const files = new Map(); // file id -> file item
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
      removeFile(id);
      return;
    }
    let file = files.get(id);
    if (!file) {
      file = controller.createTestItem(id, path.basename(uri.fsPath), uri);
      file.sortText = `2 ${file.label}`;
      folderItems(uri).add(file);
      files.set(id, file);
      updateContext();
    }
    file.children.replace(tests.map((test) => {
      const item = controller.createTestItem(`${id}::${test.name}`, test.name, uri);
      item.range = new vscode.Range(test.line, 0, test.endLine, 1000);
      item.tags = test.tags.map((tag) => new vscode.TestTag(tag.toLowerCase()));
      item.description = test.tags.join(', ');
      return item;
    }));
  }

  /** The collection for a file: that of its folder item, which is created if needed. */
  function folderItems(uri) {
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    if (!workspaceFolder) {
      return controller.items;
    }
    const names = path.relative(workspaceFolder.uri.fsPath, path.dirname(uri.fsPath))
      .split(path.sep).filter(Boolean);
    let folder = workspaceFolder.uri;
    let items = controller.items;
    const enter = (label) => {
      const id = `folder:${folder}`;
      let item = items.get(id);
      if (!item) {
        item = controller.createTestItem(id, label, folder);
        item.sortText = `1 ${label}`; // Before files
        items.add(item);
      }
      items = item.children;
    };
    if (vscode.workspace.workspaceFolders.length > 1) {
      enter(workspaceFolder.name);
    }
    for (const name of names) {
      folder = vscode.Uri.joinPath(folder, name);
      enter(name);
    }
    return items;
  }

  function removeFile(id) {
    let item = files.get(id);
    if (!item) {
      return;
    }
    files.delete(id);
    let { parent } = item;
    (parent ? parent.children : controller.items).delete(id);
    while (parent && !parent.children.size) { // Folders without tests are not shown.
      item = parent;
      parent = item.parent;
      (parent ? parent.children : controller.items).delete(item.id);
    }
    updateContext();
  }

  function updateContext() {
    vscode.commands.executeCommand('setContext', 'robotDebug.hasTests', files.size > 0);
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
      files.forEach((file) => {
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
    removeFile(uri.toString());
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
    const found = await vscode.workspace.findFiles(PATTERN, EXCLUDE);
    await Promise.all(found.filter(isInit).map(load));
    await Promise.all(found.filter((uri) => !isInit(uri)).map(load));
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
    (request, token) => runTests(controller, files, request, token, noDebug, onResult), true);
  const profiles = {
    run: profile('Run', vscode.TestRunProfileKind.Run, true),
    debug: profile('Debug', vscode.TestRunProfileKind.Debug, false),
  };

  const runItems = (items, noDebug = true) => runTests(
    controller, files,
    new vscode.TestRunRequest(items, undefined, noDebug ? profiles.run : profiles.debug),
    undefined, noDebug, onResult);

  const runFolder = (noDebug) => async (uri) => {
    if (!(uri instanceof vscode.Uri)) {
      return;
    }
    await ready;
    const items = [...files.values()].filter(
      (file) => file.uri.fsPath.startsWith(uri.fsPath + path.sep));
    if (items.length) {
      await runItems(items, noDebug);
    } else {
      vscode.window.showInformationMessage('This folder has no Robot Framework tests.');
    }
  };

  async function runFailed() {
    const items = [...failed].map(([id, file]) => {
      const parent = files.get(file);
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
    files.forEach((file) => file.children.forEach((test) => test.tags.forEach(({ id }) => {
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
    vscode.commands.registerCommand('robotDebug.runFolder', runFolder(true)),
    vscode.commands.registerCommand('robotDebug.debugFolder', runFolder(false)),
  );
  const ready = discover();
  return { files, profiles, ready };
}

function isInit(uri) {
  return /^__init__\.robot$/i.test(path.basename(uri.fsPath));
}

async function runTests(controller, files, request, requestToken, noDebug, onResult) {
  const run = controller.createTestRun(request);
  const token = requestToken || run.token;
  try {
    // One session, and so one log, for everything in a workspace folder
    const sessions = new Map();
    for (const [file, tests] of selectTests(controller, files, request)) {
      const folder = vscode.workspace.getWorkspaceFolder(file.uri);
      sessions.set(folder, (sessions.get(folder) || new Map()).set(file, tests));
    }
    for (const [folder, selected] of sessions) {
      if (token.isCancellationRequested) {
        break;
      }
      await runSession(run, folder, selected, token, noDebug, onResult);
    }
  } finally {
    run.end();
  }
}

/** Selected tests by file: Map(file item -> Set of test items). */
function selectTests(controller, files, request) {
  const selected = new Map();
  const excluded = new Set(request.exclude);
  const add = (item) => {
    if (excluded.has(item)) {
      return;
    }
    if (item.parent && files.get(item.parent.id) === item.parent) {
      selected.set(item.parent, (selected.get(item.parent) || new Set()).add(item));
    } else {
      item.children.forEach(add); // A folder or a file
    }
  };
  (request.include || controller.items).forEach(add);
  return selected;
}

let lastRunId = 0;

/** Run the selected tests of one workspace folder. */
async function runSession(run, folder, selected, token, noDebug, onResult) {
  const runId = ++lastRunId;
  const tests = [...selected.values()].flatMap((items) => [...items]);
  const pending = new Set(tests);
  pending.forEach((test) => run.enqueued(test));
  const testSelection = {}; // Only for files of which some tests are left out
  for (const [file, items] of selected) {
    if (items.size < file.children.size) {
      testSelection[file.uri.fsPath] = [...items].map((test) => test.label);
    }
  }
  const [first] = selected.keys();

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
      const test = isOurs(session) && findTest(tests, body);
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
  let started;
  try {
    started = await vscode.debug.startDebugging(
      folder,
      {
        type: 'robot-debug',
        request: 'launch',
        name: tests.length === 1 ? tests[0].label
          : selected.size === 1 ? first.label : `${selected.size} Robot files`,
        target: [...selected.keys()].map((file) => file.uri.fsPath),
        testSelection,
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
      run.errored(test, new vscode.TestMessage(started
        ? 'The test was not run. See the Debug Console.' : 'The run could not be started.'));
    }
  });
}

/** Different files may have tests with the same name. */
function findTest(tests, { name, source }) {
  const normalize = (file) => (process.platform === 'win32'
    ? path.normalize(file).toLowerCase() : path.normalize(file));
  const named = tests.filter((test) => test.label === name);
  return named.length < 2 || !source ? named[0]
    : named.find((test) => normalize(test.uri.fsPath) === normalize(source));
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
