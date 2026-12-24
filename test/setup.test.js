'use strict';

const assert = require('node:assert');
const Module = require('node:module');
const test = require('node:test');

let choice; // The button that is clicked
let settings = {};
let hasPythonExtension = true;
let calls = [];
let exitCode = 0;
let onEnd;
const vscode = {
  Task: class { constructor(definition, scope, name, source, execution) { Object.assign(this, { name, execution }); } },
  TaskScope: { Global: 1 },
  ProcessExecution: class { constructor(process, args) { Object.assign(this, { process, args }); } },
  tasks: {
    onDidEndTaskProcess: (listener) => { onEnd = listener; return { dispose() {} }; },
    executeTask: async (task) => {
      calls.push([task.execution.process, ...task.execution.args]);
      const execution = { task };
      setImmediate(() => onEnd({ execution, exitCode }));
      return execution;
    },
  },
  window: {
    showErrorMessage: async (message, options) => (options ? choice : void calls.push([message])),
    showInformationMessage: async (message) => { calls.push([message]); },
  },
  workspace: { getConfiguration: () => ({ get: (name) => settings[name] }) },
  extensions: { getExtension: () => (hasPythonExtension ? {} : undefined) },
  commands: { executeCommand: async (...command) => { calls.push(command); } },
};
const load = Module._load;
Module._load = (name, ...rest) => (name === 'vscode' ? vscode : load(name, ...rest));
const { offerSetup } = require('../src/setup');

async function click(button, configured) {
  choice = button;
  calls = [];
  await offerSetup('C:\\my python\\python.exe', undefined, configured);
  return calls;
}

test('installs with the interpreter that was used', async () => {
  const pip = ['C:\\my python\\python.exe', '-m', 'pip', 'install', 'robotframework'];
  assert.deepStrictEqual(await click('Install Robot Framework'),
    [pip, ['Robot Framework is installed. Start your tests again.']]);
  exitCode = 1;
  assert.deepStrictEqual(await click('Install Robot Framework'),
    [pip, ['Robot Framework could not be installed. The terminal shows the reason.']]);
});

test('opens what decides the interpreter', async () => {
  assert.deepStrictEqual(await click('Select Interpreter'), [['python.setInterpreter']]);
  assert.deepStrictEqual(await click('Select Interpreter', true),
    [['workbench.action.debug.configure']]);
  const openSetting = [['workbench.action.openSettings', 'robotDebug.python']];
  settings = { python: 'python3' };
  assert.deepStrictEqual(await click('Select Interpreter'), openSetting);
  settings = {};
  hasPythonExtension = false;
  assert.deepStrictEqual(await click('Select Interpreter'), openSetting);
});

test('does nothing when cancelled', async () => {
  assert.deepStrictEqual(await click(undefined), []);
});
