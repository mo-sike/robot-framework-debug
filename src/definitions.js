'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vscode = require('vscode');
const { libraryInfo } = require('./libraries');
const { variableAt } = require('./parser');
const { findPython } = require('./python');
const {
  normalize, parseSource, keywordCells, createdVariables, variableName, matchesEmbedded,
} = require('./source');

const PREFIX = /^(given|when|then|and|but) +/i;
const parsed = new Map(); // file -> { stamp, source }

/** Go to Definition for keywords, variables and imported files. */
function registerDefinitions(context) {
  const output = vscode.window.createOutputChannel('Robot Framework Debug');
  context.subscriptions.push(output, vscode.languages.registerDefinitionProvider(
    'robotframework', {
      provideDefinition: (document, position) => findDefinition(
        document, position, (message) => output.appendLine(message)),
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
  return keywordCells(statement).includes(cell)
    ? link(cell, await findKeyword(cell.text, main, settings, report)) : undefined;
}

/** What `robot` would get from the workspace: its working directory and some of its options. */
function readSettings(uri) {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  const cwd = folder ? folder.uri.fsPath : path.dirname(uri.fsPath);
  const args = vscode.workspace.getConfiguration('robotDebug', uri).get('args') || [];
  const searchPath = [];
  const variables = new Map();
  args.forEach((arg, index) => {
    const [, option, inline] = /^(--?\w+)(?:=(.*))?$/s.exec(arg) || [];
    const value = inline === undefined ? args[index + 1] : inline;
    if (value === undefined) {
      return;
    }
    if (option === '-P' || /^--pythonpath$/i.test(option)) {
      // Several folders may be given, but `C:\lib` is one.
      searchPath.push(...value.split(/;|:(?![\\/])/).map((item) => path.resolve(cwd, item)));
    } else if (option === '-v' || /^--variable$/i.test(option)) {
      const [name, ...rest] = value.split(':');
      variables.set(normalize(name), rest.join(':'));
    }
  });
  return { folder, cwd, searchPath, variables };
}

function readSource(file) {
  const open = vscode.workspace.textDocuments.find(({ uri }) => uri.scheme === 'file'
    && path.relative(uri.fsPath, file) === '');
  try {
    const stamp = open ? `v${open.version}` : fs.statSync(file).mtimeMs;
    let entry = parsed.get(file);
    if (!entry || entry.stamp !== stamp) {
      entry = { stamp, source: parseSource(open ? open.getText() : fs.readFileSync(file, 'utf8')) };
      parsed.set(file, entry);
    }
    return entry.source;
  } catch {
    return undefined;
  }
}

/** The file itself and the resource files it imports, also indirectly: [{ file, source }]. */
function withResources(main, settings) {
  const found = [main];
  for (const item of found) { // Grows during the loop
    for (const imported of item.source.imports) {
      if (imported.kind === 'resource') {
        const file = findFile(imported.name.text, item, main, settings);
        const source = file && !found.some((other) => path.relative(other.file, file) === '')
          && readSource(file);
        if (source) {
          found.push({ file, source });
        }
      }
    }
  }
  return found;
}

/** Replaces variables that are known without running anything. Undefined if some are not. */
function replaceVariables(text, item, main, settings, depth = 0) {
  const fixed = {
    curdir: path.dirname(item.file), execdir: settings.cwd, tempdir: os.tmpdir(),
    '/': path.sep, ':': path.delimiter, space: ' ', empty: '',
  };
  let unknown = depth > 10;
  const replaced = unknown ? '' : text.replace(/([$%])\{([^{}]+)\}/g, (all, kind, name) => {
    if (kind === '%') {
      const [variable, ...initial] = name.split('=');
      const value = process.env[variable];
      unknown ||= value === undefined && !initial.length;
      return value === undefined ? initial.join('=') : value;
    }
    const key = normalize(name);
    if (key in fixed) {
      return fixed[key];
    }
    if (settings.variables.has(key)) {
      return settings.variables.get(key);
    }
    for (const { source } of [item, main]) {
      const variable = source.variables.find((other) => variableName(other.text) === key);
      if (variable && variable.values.length === 1) {
        const value = replaceVariables(variable.values[0], item, main, settings, depth + 1);
        unknown ||= value === undefined;
        return value;
      }
    }
    unknown = true;
    return '';
  });
  return unknown ? undefined : replaced;
}

function findFile(text, item, main, settings) {
  const replaced = replaceVariables(text, item, main, settings);
  if (!replaced) {
    return undefined;
  }
  const name = replaced.replace(/\\\\/g, '\\');
  const environment = (process.env.PYTHONPATH || '').split(path.delimiter).filter(Boolean);
  return [path.dirname(item.file), ...settings.searchPath, settings.cwd, ...environment]
    .map((folder) => path.resolve(folder, name))
    .find((file) => fs.existsSync(file));
}

async function readLibrary({ name, args }, item, main, settings, report) {
  let library = replaceVariables(name.text, item, main, settings);
  if (!library) {
    return undefined;
  }
  if (/\.py$|[\\/]$/i.test(library)) {
    library = findFile(name.text, item, main, settings);
    if (!library) {
      return undefined;
    }
  }
  return libraryInfo({
    python: await findPython(undefined, settings.folder),
    cwd: settings.cwd,
    searchPath: settings.searchPath,
    name: library,
    args: args.map((arg) => replaceVariables(arg, item, main, settings) ?? arg),
  }, report);
}

async function findImport(imported, main, settings, report) {
  if (imported.kind !== 'library') {
    const file = findFile(imported.name.text, main, main, settings);
    return file && fs.statSync(file).isFile() ? { file, line: 0 } : undefined;
  }
  const info = await readLibrary(imported, main, main, settings, report);
  return info && info.source ? { file: info.source, line: Math.max(info.line, 1) - 1 } : undefined;
}

/** Robot's order: the file itself, resource files, libraries, and BuiltIn last. */
async function findKeyword(call, main, settings, report) {
  const sources = withResources(main, settings);
  const names = PREFIX.test(call) ? [call, call.replace(PREFIX, '')] : [call];
  const select = (owner, keywords) => {
    for (const matches of [(a, b) => normalize(a) === normalize(b), matchesEmbedded]) {
      for (const name of names) {
        const found = keywords.filter((keyword) => matches(keyword.name, name)
          || matches(`${owner}.${keyword.name}`, name));
        if (found.length) {
          return found;
        }
      }
    }
    return [];
  };
  const inSource = ({ file, source }) => select(
    path.basename(file, path.extname(file)),
    source.keywords.map((cell) => ({ ...cell, name: cell.text, file })));

  const own = inSource(main);
  if (own.length) {
    return own;
  }
  const shared = sources.slice(1).flatMap(inSource);
  if (shared.length) {
    return shared;
  }
  const imports = sources.flatMap((item) => item.source.imports
    .filter(({ kind }) => kind === 'library').map((imported) => ({ imported, item })));
  const builtIn = { imported: { name: { text: 'BuiltIn' }, args: [] }, item: main };
  const inLibraries = async (libraries) => {
    const found = await Promise.all(libraries.map(async ({ imported, item }) => {
      const info = await readLibrary(imported, item, main, settings, report);
      return info ? select(imported.alias || info.name, info.keywords) : [];
    }));
    const unique = new Map(); // A library may be imported in many files.
    for (const { source, line } of found.flat()) {
      if (source) {
        unique.set(`${source}:${line}`, { file: source, line: Math.max(line, 1) - 1 });
      }
    }
    return [...unique.values()];
  };
  const inImported = await inLibraries(imports);
  return inImported.length ? inImported : inLibraries([builtIn]);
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
      const local = statement.block.statements.flatMap(createdVariables).filter(isSame);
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
