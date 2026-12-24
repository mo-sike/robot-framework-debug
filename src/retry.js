'use strict';

const vscode = require('vscode');

/** Retry Failed Keyword: a button in the debug toolbar while paused on a failure. */
function registerRetry(context) {
  const setAvailable = (value) => vscode.commands.executeCommand(
    'setContext', 'robotDebug.canRetry', value);

  async function retry() {
    const session = vscode.debug.activeDebugSession;
    if (!session || session.type !== 'robot-debug') {
      return;
    }
    // The debugger reads the fixed line from the file.
    const edited = vscode.workspace.textDocuments.filter(
      (document) => document.isDirty && /\.(robot|resource)$/i.test(document.fileName));
    const saved = await Promise.all(edited.map((document) => document.save()));
    if (saved.includes(false)) {
      vscode.window.showErrorMessage('Cannot retry: the edited file could not be saved.');
      return;
    }
    try {
      await session.customRequest('robotRetry');
    } catch (error) {
      vscode.window.showErrorMessage(error.message);
    }
  }

  context.subscriptions.push(
    vscode.debug.onDidReceiveDebugSessionCustomEvent(({ event, body }) => {
      if (event === 'robotRetry') {
        setAvailable(body.available);
      }
    }),
    vscode.debug.onDidTerminateDebugSession(({ type }) => {
      if (type === 'robot-debug') {
        setAvailable(false);
      }
    }),
    vscode.commands.registerCommand('robotDebug.retry', retry),
  );
}

module.exports = { registerRetry };
