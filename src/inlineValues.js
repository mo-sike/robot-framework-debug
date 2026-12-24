'use strict';

const vscode = require('vscode');
const { variablesIn } = require('./parser');

const MAX_LENGTH = 80;

/** Shows variable values at the end of lines while paused (setting: debug.inlineValues). */
const inlineValuesProvider = {
  async provideInlineValues(document, viewPort, context) {
    const session = vscode.debug.activeDebugSession;
    if (!session || session.type !== 'robot-debug') {
      return [];
    }
    const last = context.stoppedLocation.end.line;
    let first = last;
    while (first > 0 && !/^[^\s#]/.test(document.lineAt(first).text)) {
      first--; // Up to the name of the test or keyword: others have their own variables.
    }
    const found = [];
    for (let line = first; line <= last; line++) {
      for (const variable of variablesIn(document.lineAt(line).text)) {
        found.push({ ...variable, line });
      }
    }
    if (!found.length) {
      return [];
    }
    let values;
    try {
      ({ values } = await session.customRequest('robotValues', {
        frameId: context.frameId, names: [...new Set(found.map(({ name }) => name))],
      }));
    } catch {
      return []; // Execution has already resumed.
    }
    return found.filter(({ name }) => name in values).map(({ name, line, start, end }) => {
      const value = values[name];
      const text = value.length > MAX_LENGTH ? `${value.slice(0, MAX_LENGTH)}...` : value;
      return new vscode.InlineValueText(
        new vscode.Range(line, start, line, end), `${name} = ${text}`);
    });
  },
};

module.exports = { inlineValuesProvider };
