'use strict';

const fs = require('fs');
const vscode = require('vscode');

/** Opens log.html of the latest run, from the status bar or the Command Palette. */
function registerLog(context) {
  const log = { path: undefined };
  const item = vscode.window.createStatusBarItem('robotDebug.log', vscode.StatusBarAlignment.Left);
  item.name = 'Robot Framework Log';
  item.text = '$(output) Robot log';
  item.command = 'robotDebug.openLog';
  context.subscriptions.push(
    item,
    vscode.debug.onDidReceiveDebugSessionCustomEvent(({ session, event, body }) => {
      if (session.type === 'robot-debug' && event === 'robotLogFile') {
        log.path = body.path;
        item.tooltip = `Open ${body.path}`;
        item.show();
      }
    }),
    vscode.commands.registerCommand('robotDebug.openLog', () => {
      if (!log.path) {
        vscode.window.showInformationMessage('Run a test first: there is no log yet.');
      } else if (!fs.existsSync(log.path)) {
        vscode.window.showWarningMessage(`The log no longer exists: ${log.path}`);
      } else {
        vscode.env.openExternal(vscode.Uri.file(log.path));
      }
    }),
  );
  return log;
}

module.exports = { registerLog };
