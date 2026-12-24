'use strict';

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { variableAt } = require('./parser');
const {
  readSettings, withResources, findFile, readLibrary, keywordTiers, findKeyword,
} = require('./project');
const {
  normalize, parseSource, keywordCells, createdVariables, blockVariables, variableName,
} = require('./source');

/** Go to Definition for keywords, variables and imported files. */
function registerDefinitions(context, report) {
  context.subscriptions.push(vscode.languages.registerDefinitionProvider(
    'robotframework', {
      provideDefinition: (document, position) => findDefinition(document, position, report),
    }));
}

async function findDefinition(document, { line, character }, report) {
  const main = { file: document.uri.fsPath, source: parseSource(document.getText()) };
  const isAt = (cell) => cell.line === line && cell.start <= character && character <= cell.end;
  const statement = main.source.statements.find(({ cells }) => cells.some(isAt));
  if (!statement) {
    return undefined;
  }
  const settings = readSettings(document.uri);
  const link = (cell, targets) => targets.length ? targets.map(({ file, line: at, start, end }) => {
    const target = new vscode.Range(at, start || 0, at, end || 0);
    return {
      originSelectionRange: new vscode.Range(cell.line, cell.start, cell.line, cell.end),
      targetUri: vscode.Uri.file(file), targetRange: target, targetSelectionRange: target,
    };
  }) : undefined;

  const cell = statement.cells.find(isAt);
  const variable = variableAt(document.lineAt(line).text, character);
  if (variable) {
    const text = document.lineAt(line).text.slice(variable.start, variable.end);
    const found = findVariable(text, { line, start: variable.start }, statement, main, settings);
    if (found) {
      return link({ line, ...variable }, [found]);
    }
  }
  const imported = main.source.imports.find(({ name }) => name === cell);
  if (imported) {
    const file = await findImport(imported, main, settings, report);
    return file && link(cell, [file]);
  }
  if (!keywordCells(statement).includes(cell)) {
    return undefined;
  }
  const places = new Map();
  for (const found of await findKeyword(cell.text, keywordTiers(main, settings, report))) {
    if (found.file) {
      places.set(`${found.file}:${found.line}`, found);
    }
  }
  return link(cell, [...places.values()]);
}

async function findImport(imported, main, settings, report) {
  if (imported.kind !== 'library') {
    const file = findFile(imported.name.text, main, main, settings);
    return file && fs.statSync(file).isFile() ? { file, line: 0 } : undefined;
  }
  const info = await readLibrary(imported, main, main, settings, report);
  return info && info.source ? { file: info.source, line: Math.max(info.line, 1) - 1 } : undefined;
}

/** The latest place above that gives the variable a value, or else where it is shared. */
function findVariable(text, position, statement, main, settings) {
  const full = variableName(text);
  // `${user.name}` and `${count + 1}` use a variable with a shorter name.
  const names = [full, normalize((/^[$@&]\{(\w[\w ]*)/.exec(text) || [])[1] || '')];
  const sources = withResources(main, settings);
  for (const name of names.filter(Boolean)) {
    const isSame = (cell) => variableName(cell.text) === name;
    if (statement.block) {
      const local = blockVariables(statement.block).filter(isSame);
      const before = local.filter(({ line, start }) => line < position.line
        || (line === position.line && start <= position.start));
      if (before.length || local.length) {
        const cell = before.length ? before[before.length - 1] : local[0];
        return { ...cell, file: main.file };
      }
    }
    for (const find of [
      ({ source }) => source.variables.find(isSame),
      ({ source }) => source.statements.flatMap(createdVariables)
        .find((cell) => cell.shared && isSame(cell)),
    ]) {
      for (const item of sources) {
        const cell = find(item);
        if (cell) {
          return { ...cell, file: item.file };
        }
      }
    }
  }
  return undefined;
}

module.exports = { registerDefinitions };
