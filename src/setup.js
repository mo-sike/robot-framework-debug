'use strict';

const { execFile } = require('child_process');
const vscode = require('vscode');

const PYTHON_EXTENSION = 'ms-python.python';
const MISSING = 3;
// Prints the real path too: `python` on PATH may be an alias.
const CHECK = `import sys
try:
    import robot.version
except ImportError:
    sys.stdout.buffer.write(sys.executable.encode("utf-8"))
    sys.exit(${MISSING})`;

const working = new Set(); // Interpreters that were found to have Robot Framework

/** Path of the interpreter if it lacks Robot Framework. Other problems are left to the adapter. */
function findMissingRobot(python, { cwd, env }) {
  const key = JSON.stringify([python, cwd, env]);
  if (working.has(key)) {
    return Promise.resolve(undefined);
  }
  const variables = Object.fromEntries(Object.entries({ ...process.env, ...env })
    .filter(([, value]) => value !== null && value !== undefined));
  return new Promise((resolve) => {
    execFile(python, ['-c', CHECK], { cwd, env: variables, timeout: 20000 }, (error, stdout) => {
      if (!error) {
        working.add(key);
      }
      resolve(error && error.code === MISSING ? stdout.trim() || python : undefined);
    });
  });
}

/** Offers to fix a missing Robot Framework. `configured`: the launch configuration sets the path. */
async function offerSetup(python, folder, configured) {
  const install = 'Install Robot Framework';
  const select = 'Select Interpreter';
  const choice = await vscode.window.showErrorMessage(
    'Robot Framework is not installed in this Python.', { modal: true, detail: python },
    install, select);
  if (choice === install) {
    await installRobot(python);
  } else if (choice === select) {
    await selectInterpreter(folder, configured);
  }
}

/** Runs pip in a terminal, so that its output can be read. Returns whether it succeeded. */
async function installRobot(python) {
  const task = new vscode.Task(
    { type: 'process' }, vscode.TaskScope.Global, 'Install Robot Framework', 'Robot Framework',
    new vscode.ProcessExecution(python, ['-m', 'pip', 'install', 'robotframework']), []);
  let execution;
  let listener;
  const ended = new Promise((resolve) => {
    listener = vscode.tasks.onDidEndTaskProcess((event) => {
      if (event.execution === execution || event.execution.task.name === task.name) {
        resolve(event.exitCode);
      }
    });
  });
  try {
    execution = await vscode.tasks.executeTask(task);
    const succeeded = await ended === 0;
    if (succeeded) {
      vscode.window.showInformationMessage('Robot Framework is installed. Start your tests again.');
    } else {
      vscode.window.showErrorMessage(
        'Robot Framework could not be installed. The terminal shows the reason.');
    }
    return succeeded;
  } finally {
    listener.dispose();
  }
}

/** Opens the place that decides which interpreter is used; see findPython. */
function selectInterpreter(folder, configured) {
  if (configured) {
    return vscode.commands.executeCommand('workbench.action.debug.configure');
  }
  if (!vscode.workspace.getConfiguration('robotDebug', folder).get('python')
      && vscode.extensions.getExtension(PYTHON_EXTENSION)) {
    return vscode.commands.executeCommand('python.setInterpreter');
  }
  return vscode.commands.executeCommand('workbench.action.openSettings', 'robotDebug.python');
}

module.exports = { findMissingRobot, installRobot, offerSetup };
