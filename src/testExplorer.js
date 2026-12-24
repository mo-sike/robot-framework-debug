'use strict';

const vscode = require('vscode');
const { findTests, escapePattern } = require('./parser');

const PATTERN = '**/*.robot';
const EXCLUDE = '**/{node_modules,.venv,venv,site-packages}/**';

/** Shows tests in the Testing view, with run and debug icons beside each test. */
function registerTestExplorer(context) {
  const controller = vscode.tests.createTestController('robotDebug', 'Robot Framework');
  context.subscriptions.push(controller);

  function update(uri, text) {
    const id = uri.toString();
    const tests = findTests(text);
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
      return item;
    }));
  }

  async function load(uri) {
    if (/[\\/](node_modules|\.venv|venv|site-packages)[\\/]/.test(uri.fsPath)) {
      return;
    }
    try {
      update(uri, Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8'));
    } catch {
      controller.items.delete(uri.toString());
    }
  }

  function loadDocument(document) {
    if (document.uri.scheme === 'file' && document.fileName.endsWith('.robot')) {
      update(document.uri, document.getText());
    }
  }

  async function discover() {
    const files = await vscode.workspace.findFiles(PATTERN, EXCLUDE);
    await Promise.all(files.map(load));
    vscode.workspace.textDocuments.forEach(loadDocument);
  }

  const watcher = vscode.workspace.createFileSystemWatcher(PATTERN);
  context.subscriptions.push(
    watcher,
    watcher.onDidCreate(load),
    watcher.onDidChange(load),
    watcher.onDidDelete((uri) => controller.items.delete(uri.toString())),
    vscode.workspace.onDidOpenTextDocument(loadDocument),
    vscode.workspace.onDidChangeTextDocument((event) => loadDocument(event.document)),
  );
  controller.refreshHandler = discover;

  const profile = (label, kind, noDebug) => controller.createRunProfile(
    label, kind, (request, token) => runTests(controller, request, token, noDebug), true);
  const profiles = {
    run: profile('Run', vscode.TestRunProfileKind.Run, true),
    debug: profile('Debug', vscode.TestRunProfileKind.Debug, false),
  };
  return { controller, profiles, ready: discover() };
}

async function runTests(controller, request, token, noDebug) {
  const run = controller.createTestRun(request);
  try {
    for (const [file, tests] of selectTests(controller, request)) {
      if (token.isCancellationRequested) {
        break;
      }
      await runFile(run, file, tests, token, noDebug);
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

async function runFile(run, file, tests, token, noDebug) {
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

function report(run, test, { status, message, elapsed }) {
  if (status === 'PASS') {
    run.passed(test, elapsed);
  } else if (status === 'SKIP') {
    run.skipped(test);
  } else {
    const failure = new vscode.TestMessage(message || 'Failed');
    failure.location = new vscode.Location(test.uri, test.range.start);
    run.failed(test, failure, elapsed);
  }
}

module.exports = { registerTestExplorer };
