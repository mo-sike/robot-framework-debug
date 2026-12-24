'use strict';

const os = require('os');
const path = require('path');
const vscode = require('vscode');
const { registerCompletion } = require('./completion');
const { registerDefinitions } = require('./definitions');
const { registerDiagnostics } = require('./diagnostics');
const { variableAt } = require('./parser');
const { inlineValuesProvider } = require('./inlineValues');
const { registerLog } = require('./log');
const { findPython } = require('./python');
const { registerRetry } = require('./retry');
const { findMissingRobot, offerSetup } = require('./setup');
const { registerTestExplorer } = require('./testExplorer');

const TYPE = 'robot-debug';
const LANGUAGE = 'robotframework';

const configurationProvider = {
  provideDebugConfigurations() {
    return [{ name: 'Robot: current file', type: TYPE, request: 'launch', target: '${file}' }];
  },

  resolveDebugConfiguration(folder, config) {
    if (!config.type && !config.request) { // F5 without a launch.json
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.languageId !== LANGUAGE) {
        return config;
      }
      Object.assign(config, configurationProvider.provideDebugConfigurations()[0]);
    }
    config.internalConsoleOptions ??= 'openOnSessionStart';
    return config;
  },

  async resolveDebugConfigurationWithSubstitutedVariables(folder, config) {
    const targets = [config.target || []].flat();
    if (!targets.length) {
      vscode.window.showErrorMessage('Set "target" to the .robot file or folder to run.');
      return undefined;
    }
    if (targets.some((target) => target.endsWith('.resource'))) {
      vscode.window.showErrorMessage(
        'Resource files contain no tests. Start from the .robot file that uses it; '
        + 'breakpoints in the resource file will work.');
      return undefined;
    }
    config.target = targets;
    config.cwd ||= folder ? folder.uri.fsPath
      : path.isAbsolute(targets[0]) ? path.dirname(targets[0]) : os.homedir();
    const common = vscode.workspace.getConfiguration('robotDebug', folder).get('args') || [];
    config.args = [...common, ...(config.args || [])];
    const [major, minor] = vscode.version.split('.').map(Number);
    config.replacesAfterCursor = major > 1 || minor >= 148; // Suggestions in the Debug Console
    const missing = await findMissingRobot(await findPython(config.python, folder), config);
    if (missing) {
      offerSetup(missing, folder, Boolean(config.python)).catch((error) => {
        console.error('Robot Framework Debug: setup failed', error);
      });
      return undefined;
    }
    return config;
  },
};

const adapterFactory = {
  async createDebugAdapterDescriptor({ configuration, workspaceFolder }) {
    const python = await findPython(configuration.python, workspaceFolder);
    const script = path.join(__dirname, '..', 'python', 'launch.py');
    return new vscode.DebugAdapterExecutable(python, ['-u', script], {
      cwd: configuration.cwd,
      env: configuration.env,
    });
  },
};

const hoverProvider = {
  provideEvaluatableExpression(document, position) {
    const found = variableAt(document.lineAt(position.line).text, position.character);
    return found && new vscode.EvaluatableExpression(
      new vscode.Range(position.line, found.start, position.line, found.end));
  },
};

function startFile(noDebug) {
  return async (resource) => {
    const editor = vscode.window.activeTextEditor;
    const uri = resource instanceof vscode.Uri ? resource : editor && editor.document.uri;
    if (!uri) {
      return;
    }
    await vscode.debug.startDebugging(
      vscode.workspace.getWorkspaceFolder(uri),
      { type: TYPE, request: 'launch', name: path.basename(uri.fsPath), target: uri.fsPath },
      { noDebug },
    );
  };
}

function activate(context) {
  context.subscriptions.push(
    vscode.debug.registerDebugConfigurationProvider(TYPE, configurationProvider),
    vscode.debug.registerDebugAdapterDescriptorFactory(TYPE, adapterFactory),
    vscode.languages.registerEvaluatableExpressionProvider(LANGUAGE, hoverProvider),
    vscode.languages.registerInlineValuesProvider(LANGUAGE, inlineValuesProvider),
    vscode.commands.registerCommand('robotDebug.debugFile', startFile(false)),
    vscode.commands.registerCommand('robotDebug.runFile', startFile(true)),
  );
  const output = vscode.window.createOutputChannel('Robot Framework Debug');
  context.subscriptions.push(output);
  const report = (message) => output.appendLine(message);
  registerDefinitions(context, report);
  registerCompletion(context, report);
  registerDiagnostics(context, report);
  registerRetry(context);
  return { ...registerTestExplorer(context), log: registerLog(context), inlineValuesProvider };
}

module.exports = { activate };
