'use strict';
// Runs inside VS Code: see "Development" in README.md.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vscode = require('vscode');

const MAIN = path.join(__dirname, '..', 'fixtures', 'main.robot');

function eventually(check, what) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = async () => {
      const value = await check();
      if (value) {
        resolve(value);
      } else if (Date.now() - started > 15000) {
        reject(new Error(`Timed out waiting for ${what}`));
      } else {
        setTimeout(poll, 100);
      }
    };
    poll();
  });
}

exports.run = async () => {
  const extension = vscode.extensions.getExtension('mo-sike.robot-framework-debug');
  const { files, profiles, ready, log, inlineValuesProvider } = await extension.activate();
  await vscode.workspace.getConfiguration('robotDebug').update(
    'python', process.env.ROBOT_DEBUG_TEST_PYTHON, vscode.ConfigurationTarget.Global);
  await vscode.workspace.getConfiguration('robotDebug').update(
    'args', ['--outputdir', process.env.ROBOT_DEBUG_TEST_OUTPUT], vscode.ConfigurationTarget.Global);

  // A Python without Robot Framework: nothing starts, and it can be installed (needs a network)
  const bare = process.env.ROBOT_DEBUG_TEST_BARE_PYTHON;
  if (bare) {
    const { findMissingRobot, installRobot } = require(
      path.join(extension.extensionPath, 'src', 'setup'));
    const launch = { type: 'robot-debug', request: 'launch', name: 'bare', target: MAIN, python: bare };
    assert.strictEqual(await vscode.debug.startDebugging(undefined, launch), false);
    const missing = await findMissingRobot(bare, {});
    assert.strictEqual(path.normalize(missing).toLowerCase(), path.normalize(bare).toLowerCase());
    assert.strictEqual(await installRobot(missing), true);
    assert.strictEqual(await findMissingRobot(bare, {}), undefined);
    const bareEnded = new Promise((resolve) => { vscode.debug.onDidTerminateDebugSession(resolve); });
    assert.strictEqual(await vscode.debug.startDebugging(undefined, launch, { noDebug: true }), true);
    await bareEnded;
  }

  const document = await vscode.workspace.openTextDocument(MAIN);
  await vscode.window.showTextDocument(document);
  assert.strictEqual(document.languageId, 'robotframework');
  const line = document.getText().split(/\r?\n/).findIndex((text) => text.includes('Add One'));

  // Debug the active file: breakpoint, position, evaluation, stepping into a resource file
  vscode.debug.addBreakpoints([new vscode.SourceBreakpoint(
    new vscode.Location(document.uri, new vscode.Position(line, 0)))]);
  await vscode.commands.executeCommand('robotDebug.debugFile');
  const frame = await eventually(
    () => vscode.debug.activeStackItem && vscode.debug.activeStackItem.frameId, 'the breakpoint');
  assert.strictEqual(vscode.window.activeTextEditor.selection.active.line, line);
  const session = vscode.debug.activeDebugSession;
  const value = await session.customRequest('evaluate',
    { expression: '${x}', frameId: frame, context: 'hover' });
  assert.strictEqual(value.result, '41');
  const here = new vscode.Range(line, 0, line, 0);
  const inline = await inlineValuesProvider.provideInlineValues(document, here,
    { frameId: frame, stoppedLocation: here });
  assert.deepStrictEqual(inline.map(({ text }) => text), ['${x} = 41']);
  await vscode.commands.executeCommand('workbench.action.debug.stepInto');
  await eventually(() => vscode.window.activeTextEditor
    && vscode.window.activeTextEditor.document.fileName.endsWith('common.resource'), 'step into');
  const ended = new Promise((resolve) => { vscode.debug.onDidTerminateDebugSession(resolve); });
  await vscode.commands.executeCommand('workbench.action.debug.stop');
  await ended;
  vscode.debug.removeBreakpoints(vscode.debug.breakpoints);

  // Run button, F5, breakpoint, Step Over, then Step Into a keyword written in Python
  const shop = await vscode.workspace.openTextDocument(path.join(path.dirname(MAIN), 'shop.robot'));
  await vscode.window.showTextDocument(shop);
  const outcome = {};
  const listener = vscode.debug.onDidReceiveDebugSessionCustomEvent(({ event, body }) => {
    if (event === 'robotTestEnded') {
      outcome[body.name] = body.status;
    }
  });
  const ranToEnd = new Promise((resolve) => { vscode.debug.onDidTerminateDebugSession(resolve); });
  await vscode.commands.executeCommand('robotDebug.runFile', shop.uri);
  await ranToEnd;
  assert.deepStrictEqual(outcome, { Order: 'PASS' });
  listener.dispose();

  const at = (file, text) => eventually(() => {
    const editor = vscode.window.activeTextEditor;
    return vscode.debug.activeStackItem && editor && editor.document.fileName.endsWith(file)
      && editor.document.lineAt(editor.selection.active.line).text.includes(text);
  }, `${file}: ${text}`);
  const lineOf = (text) => shop.getText().split(/\r?\n/).findIndex((item) => item.includes(text));
  await vscode.window.showTextDocument(shop);
  vscode.debug.addBreakpoints([new vscode.SourceBreakpoint(
    new vscode.Location(shop.uri, new vscode.Position(lineOf('Should Be Equal'), 0)))]);
  await vscode.commands.executeCommand('workbench.action.debug.start'); // F5, no launch.json
  await at('shop.robot', 'Should Be Equal');
  await vscode.commands.executeCommand('workbench.action.debug.stepOver');
  await at('shop.robot', 'Checkout');
  await vscode.commands.executeCommand('workbench.action.debug.stepInto');
  await at('ShopLibrary.py', 'run_keyword');
  const shopEnded = new Promise((resolve) => { vscode.debug.onDidTerminateDebugSession(resolve); });
  await vscode.commands.executeCommand('workbench.action.debug.continue');
  await shopEnded;
  vscode.debug.removeBreakpoints(vscode.debug.breakpoints);

  // Run selected tests through the Testing view
  await ready;
  const file = files.get(document.uri.toString());
  assert.ok(file, 'main.robot is listed');
  const results = {};
  vscode.debug.onDidReceiveDebugSessionCustomEvent(({ event, body }) => {
    if (event === 'robotTestEnded') {
      results[body.name] = body.status;
    }
  });
  const include = [];
  file.children.forEach((item) => {
    if (['Simple', 'Unhandled Failure'].includes(item.label)) {
      include.push(item);
    }
  });
  const source = new vscode.CancellationTokenSource();
  await profiles.run.runHandler(new vscode.TestRunRequest(include), source.token);
  assert.deepStrictEqual(results, { Simple: 'PASS', 'Unhandled Failure': 'FAIL' });
  assert.strictEqual(path.basename(log.path), 'log.html');
  assert.ok((await vscode.commands.getCommands(true)).includes('robotDebug.openLog'));

  // Rerun only what failed
  Object.keys(results).forEach((name) => delete results[name]);
  await vscode.commands.executeCommand('robotDebug.runFailed');
  assert.deepStrictEqual(results, { 'Unhandled Failure': 'FAIL' });

  // Tags, also from __init__.robot
  const failing = files.get(
    vscode.Uri.file(path.join(path.dirname(MAIN), 'failing', 'failures.robot')).toString());
  const tags = {};
  failing.children.forEach((item) => { tags[item.label] = item.tags.map(({ id }) => id); });
  assert.deepStrictEqual(tags, {
    'Handled Then Failed': ['from init', 'smoke', 'slow'], 'Unmatched Except': ['from init'],
  });

  // Run by tag
  Object.keys(results).forEach((name) => delete results[name]);
  await vscode.commands.executeCommand('robotDebug.runTag', ['Slow']);
  assert.deepStrictEqual(results, { 'Handled Then Failed': 'FAIL' });

  // A folder runs as one session, and results go to the right one of two tests with one name
  const shared = vscode.Uri.file(path.join(path.dirname(MAIN), 'shared'));
  const second = files.get(vscode.Uri.joinPath(shared, 'deeper', 'second.robot').toString());
  assert.strictEqual(second.parent.label, 'deeper');
  assert.strictEqual(second.parent.parent.label, 'shared');
  assert.strictEqual(second.parent.parent.parent, undefined);
  const { TestRunRequest } = vscode;
  const runs = [];
  const ran = [];
  vscode.debug.onDidStartDebugSession((item) => runs.push(item.name));
  vscode.debug.onDidReceiveDebugSessionCustomEvent(({ event, body }) => {
    if (event === 'robotTestEnded') {
      ran.push(`${path.basename(body.source)} ${body.name} ${body.status}`);
    }
  });
  const everything = ['first.robot Only In First [x] PASS', 'first.robot Same Name FAIL',
    'second.robot Same Name PASS', 'third.robot Not Selected FAIL'];
  await profiles.run.runHandler(new TestRunRequest([second.parent.parent]), source.token);
  assert.deepStrictEqual(ran.splice(0).sort(), everything);
  assert.deepStrictEqual(runs.splice(0), ['3 Robot files']);
  await vscode.commands.executeCommand('robotDebug.runFolder', shared);
  assert.deepStrictEqual(ran.splice(0).sort(), everything);
  await profiles.run.runHandler(
    new TestRunRequest([second.parent.parent], [second.parent]), source.token);
  assert.deepStrictEqual(ran.splice(0).sort(), everything.slice(0, 2));
  // Only the tests that failed last time, of which one shares its name with a passed test
  await vscode.commands.executeCommand('robotDebug.runFailed');
  assert.ok(ran.includes(everything[1]) && ran.includes(everything[3]));
  assert.ok(!ran.includes(everything[0]) && !ran.includes(everything[2]));

  // Fix and retry, with a file that has unsaved changes
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'robot-debug-'));
  const copy = path.join(folder, 'retry.robot');
  fs.copyFileSync(path.join(path.dirname(MAIN), 'retry.robot'), copy);
  const broken = await vscode.workspace.openTextDocument(copy);
  await vscode.window.showTextDocument(broken);
  ran.length = 0;
  const available = [];
  vscode.debug.onDidReceiveDebugSessionCustomEvent(({ event, body }) => {
    if (event === 'robotRetry') {
      available.push(body.available);
    }
  });
  await vscode.debug.startDebugging(undefined, {
    type: 'robot-debug', request: 'launch', name: 'retry', target: copy, args: ['--test', 'Assign'],
  });
  await at('retry.robot', '1 / 0');
  const fix = new vscode.WorkspaceEdit();
  const start = broken.getText().indexOf('1 / 0');
  fix.replace(broken.uri, new vscode.Range(
    broken.positionAt(start), broken.positionAt(start + 5)), '40 + 2');
  await vscode.workspace.applyEdit(fix);
  assert.ok(broken.isDirty);
  assert.deepStrictEqual(available, [true]);
  const retried = new Promise((resolve) => { vscode.debug.onDidTerminateDebugSession(resolve); });
  await vscode.commands.executeCommand('robotDebug.retry');
  await retried;
  assert.deepStrictEqual(ran, ['retry.robot Assign PASS']);
  assert.deepStrictEqual(available, [true, false]);
  assert.ok(!broken.isDirty);
  fs.rmSync(folder, { recursive: true, force: true });

  // Go to Definition
  const definitions = path.join(path.dirname(MAIN), 'definitions');
  const calls = await vscode.workspace.openTextDocument(path.join(definitions, 'main.robot'));
  const definition = async (text, within = text, from = calls) => {
    const offset = from.getText().indexOf(text);
    assert.ok(offset >= 0, text);
    const found = await vscode.commands.executeCommand('vscode.executeDefinitionProvider',
      from.uri, from.positionAt(offset + text.indexOf(within) + 1));
    return Promise.all(found.map(async ({ targetUri, targetRange }) => {
      const target = await vscode.workspace.openTextDocument(targetUri);
      return `${path.basename(targetUri.fsPath)}: ${target.lineAt(targetRange.start.line).text.trim()}`;
    }));
  };
  const actual = [];
  const expected = [
    ['Own Keyword    ${local}', 'Own', 'main.robot: Own Keyword'],
    ['own_keyword    again', 'own', 'main.robot: Own Keyword'],
    ['Shared Keyword    one', 'Shared', 'shared.resource: Shared Keyword'],
    ['shared.Shared Keyword', 'Shared Key', 'shared.resource: Shared Keyword'],
    ['Deep Keyword', 'Deep', 'deep.resource: Deep Keyword'],
    ['Given user "Aino" logs in', 'user', 'deep.resource: User "${name}" logs in'],
    ['Python Keyword', 'Python', 'Library.py: def python_keyword(self, value=None):'],
    ['Renamed In Python', 'Renamed', 'Library.py: def other(self):'],
    ['Alias.Python Keyword', 'Alias', 'Library.py: def python_keyword(self, value=None):'],
    ['Run Keyword If    True    Own Keyword', 'Own', 'main.robot: Own Keyword'],
    ['ELSE    Shared Keyword', 'Shared', 'shared.resource: Shared Keyword'],
    ['Suite Setup    Shared Keyword', 'Shared', 'shared.resource: Shared Keyword'],
    ['[Teardown]    Deep Keyword', 'Deep', 'deep.resource: Deep Keyword'],
    ['${local}    # use', 'local', 'main.robot: ${local} =    Set Variable    1'],
    ['${local}    # again', 'local', 'main.robot: ${local} =    Set Variable    2'],
    ['${FROM SUITE}[0]', 'FROM', 'main.robot: ${FROM_SUITE}    value'],
    ['${from shared.upper()}', 'from', 'shared.resource: ${FROM SHARED}    value'],
    ['${argument}    # use', 'argument', 'main.robot: [Arguments]    ${argument}=default'],
    ['${item}    # use', 'item', 'main.robot: FOR    ${item}    IN    a    b'],
    ['${RESOURCES}/shared.resource', 'shared.', 'shared.resource: *** Settings ***'],
    ['Library.py    AS', 'Lib', 'Library.py: class Library:'],
  ];
  for (const [text, within] of expected) {
    actual.push([text, within, ...await definition(text, within)]);
  }
  assert.deepStrictEqual(actual, expected);
  const [builtIn] = await definition('Log    ${local}', 'Log');
  assert.ok(builtIn.startsWith('BuiltIn.py: '), builtIn);
  assert.deepStrictEqual(await definition('No Such Keyword'), []);
  assert.deepStrictEqual(await definition('Log    Own Keyword', 'Own'), []); // Only text
  // Also when edited and not saved
  const insertion = new vscode.WorkspaceEdit();
  insertion.insert(calls.uri, new vscode.Position(calls.lineCount, 0), '\nNo Such Keyword\n    Log    x\n');
  await vscode.workspace.applyEdit(insertion);
  assert.deepStrictEqual(await definition('No Such Keyword'), ['main.robot: No Such Keyword']);

  // Suggestions while typing: `|` is the cursor
  const EMPTY = new vscode.Position(0, 0);
  const fresh = calls.getText();
  const suggest = async (typed, place = '    Log    Own Keyword\n') => {
    const edit = new vscode.WorkspaceEdit();
    const at = fresh.indexOf(place);
    assert.ok(at >= 0, place);
    const changed = fresh.slice(0, at) + typed.replace('|', '') + '\n' + fresh.slice(at);
    edit.replace(calls.uri, new vscode.Range(EMPTY, calls.positionAt(1e6)), changed);
    await vscode.workspace.applyEdit(edit);
    const cursor = calls.positionAt(at + typed.indexOf('|'));
    const { items } = await vscode.commands.executeCommand(
      'vscode.executeCompletionItemProvider', calls.uri, cursor);
    const kinds = vscode.CompletionItemKind;
    return items.filter(({ kind }) => kind !== kinds.Text && kind !== kinds.Snippet)
      .map((item) => ({ ...item, label: item.label.label || item.label,
        replaced: calls.getText(item.range.replacing || item.range) }));
  };
  const labels = (items) => items.map(({ label }) => label);
  const find = (items, name) => {
    const item = items.find(({ label }) => label === name);
    assert.ok(item, `${name} in ${labels(items).slice(0, 40)}`);
    return item;
  };
  let items = await suggest('    own key|');
  assert.strictEqual(find(items, 'Own Keyword').replaced, 'own key');
  assert.ok(find(items, 'Own Keyword').sortText < find(items, 'Shared Keyword').sortText);
  assert.ok(find(items, 'Shared Keyword').sortText < find(items, 'Python Keyword').sortText);
  assert.ok(find(items, 'Python Keyword').sortText < find(items, 'Log').sortText);
  assert.ok(find(items, 'Python Keyword').documentation.value.includes('Does **something**.'));
  assert.strictEqual(find(items, 'User "${name}" logs in').insertText.value, 'User "${1:name}" logs in');
  find(items, 'FOR');
  assert.strictEqual(find(await suggest('    ${x} =    |'), 'Own Keyword').replaced, '');
  assert.strictEqual(find(await suggest('    Given user|'), 'User "${name}" logs in').replaced, 'user');
  find(await suggest('    Alias.py|'), 'Alias.Python Keyword');
  find(await suggest('    Run Keyword If    True    own|'), 'Own Keyword');
  find(await suggest('    IF    True    own|'), 'Own Keyword');
  find(await suggest('    [Setup]    own|'), 'Own Keyword');
  find(await suggest('Test Setup    sh|', 'Suite Setup'), 'Shared Keyword');
  assert.deepStrictEqual(labels(await suggest('    Log    own|')), []); // Only text
  assert.deepStrictEqual(labels(await suggest('    # own|')), []);
  assert.deepStrictEqual(labels(await suggest('    Own Keyword    |')), ['argument=']);
  assert.deepStrictEqual(labels(await suggest('    Log    hi\n    ...    lev|')).includes('level='), true);
  assert.ok(!labels(await suggest('    Log    level=INFO    |')).includes('level='));
  assert.ok(!labels(await suggest('    Log    mess|')).includes('message='));
  items = await suggest('    Log    ${|}');
  assert.strictEqual(find(items, '${local}').replaced, '${}');
  assert.strictEqual(find(items, '${FROM_SUITE}').detail, 'value');
  find(items, '${FROM SHARED}');
  find(items, '${OUTPUT_DIR}');
  assert.ok(!labels(items).includes('${item}') && !labels(items).includes('${argument}'));
  assert.strictEqual(find(await suggest('    [Doc|]'), '[Documentation]').replaced, '[Doc]');
  find(await suggest('Suite T|', 'Suite Setup'), 'Suite Teardown');
  find(await suggest('*** K|'), '*** Keywords ***');

  // Help on hover
  const [help] = await vscode.commands.executeCommand('vscode.executeHoverProvider', calls.uri,
    calls.positionAt(calls.getText().indexOf('Python Keyword') + 1));
  assert.ok(help.contents[0].value.includes('Python Keyword(value=None)'), help.contents[0].value);

  // Warnings: exactly on the lines marked in the files, and nowhere else
  const warnings = path.join(path.dirname(MAIN), 'warnings');
  const warned = {};
  const resultOf = ({ uri }) => vscode.languages.getDiagnostics(uri)
    .filter(({ source: from }) => from === 'Robot Framework');
  const linesOf = (from) => resultOf(from).map(({ range }) => range.start.line + 1)
    .sort((a, b) => a - b);
  const marked = (from) => from.getText().split(/\r?\n/)
    .flatMap((text, index) => (text.endsWith('# wrong') ? [index + 1] : []));
  for (const name of ['tricky.robot', 'imports.robot', 'parts/helpers.resource',
    'runtime.robot', 'unused.resource']) {
    warned[name] = await vscode.workspace.openTextDocument(path.join(warnings, name));
  }
  await eventually(() => Object.values(warned).slice(0, 3)
    .every((from) => linesOf(from).length >= marked(from).length), 'warnings').catch(() => {});
  await new Promise((resolve) => { setTimeout(resolve, 2000); }); // For any that should not come
  for (const [name, from] of Object.entries(warned)) {
    assert.deepStrictEqual(linesOf(from), marked(from), name);
  }
  // The other files have only one mistake.
  const others = [];
  for (const uri of await vscode.workspace.findFiles('**/*.{robot,resource}', '**/{warnings,definitions}/**')) {
    others.push(await vscode.workspace.openTextDocument(uri));
  }
  assert.ok(others.length > 8);
  await new Promise((resolve) => { setTimeout(resolve, 3000); });
  assert.deepStrictEqual(others.flatMap((from) => resultOf(from)
    .map(({ message }) => `${path.basename(from.fileName)}: ${message}`)),
  ["retry.robot: No keyword with name 'Lgo' found. Did you mean 'Log'?"]); // Used to test retry
  const typo = resultOf(warned['tricky.robot']).find(({ message }) => message.includes("'Loog'"));
  assert.strictEqual(typo.message, "No keyword with name 'Loog' found. Did you mean 'Log'?");
  assert.strictEqual(warned['tricky.robot'].getText(typo.range), 'Loog');
  // They go away when the mistake is corrected, and when they are turned off.
  const correction = new vscode.WorkspaceEdit();
  correction.replace(warned['tricky.robot'].uri, typo.range, 'Log');
  await vscode.workspace.applyEdit(correction);
  await eventually(() => linesOf(warned['tricky.robot']).length
    === marked(warned['tricky.robot']).length - 1, 'a corrected warning');
  await vscode.workspace.getConfiguration('robotDebug').update(
    'warnings', false, vscode.ConfigurationTarget.Global);
  await eventually(() => !linesOf(warned['tricky.robot']).length, 'warnings to be turned off');

  // Failures are located where they happened
  const { createFailure } = require(path.join(extension.extensionPath, 'src', 'testExplorer'));
  const [test] = include;
  const failure = createFailure(test, 'text', [
    { name: 'Fail', source: MAIN, line: 5 }, { name: 'Outer', source: MAIN, line: 9 }]);
  assert.strictEqual(failure.location.range.start.line, 4);
  assert.strictEqual(failure.stackTrace.length, 2);
  assert.ok(createFailure(test, 'text', []).location.range.start.isEqual(test.range.start));
};
