'use strict';

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');

/** Choose the interpreter: launch configuration, setting, Python extension, venv, PATH. */
async function findPython(configured, folder) {
  const root = folder ? folder.uri.fsPath : '';
  const setting = vscode.workspace.getConfiguration('robotDebug', folder).get('python');
  const explicit = configured || setting;
  if (explicit) {
    const expanded = explicit.replace(/\$\{workspaceFolder\}/g, root);
    const isRelativePath = /[\\/]/.test(expanded) && !path.isAbsolute(expanded);
    return isRelativePath ? path.join(root, expanded) : expanded;
  }
  return (await fromPythonExtension(folder)) || fromVirtualEnv(root)
    || (process.platform === 'win32' ? 'python' : 'python3');
}

async function fromPythonExtension(folder) {
  const extension = vscode.extensions.getExtension('ms-python.python');
  if (!extension) {
    return undefined;
  }
  try {
    const { environments } = await extension.activate();
    const active = environments.getActiveEnvironmentPath(folder && folder.uri);
    const environment = await environments.resolveEnvironment(active);
    return environment && environment.executable.uri && environment.executable.uri.fsPath;
  } catch (error) {
    console.warn('Robot Framework Debug: cannot query the Python extension', error);
    return undefined;
  }
}

function fromVirtualEnv(root) {
  const executable = process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'];
  return root && ['.venv', 'venv']
    .map((name) => path.join(root, name, ...executable))
    .find((candidate) => fs.existsSync(candidate));
}

module.exports = { findPython };
