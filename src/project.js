'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vscode = require('vscode');
const { libraryInfo } = require('./libraries');
const { findPython } = require('./python');
const { normalize, parseSource, variableName, matchesEmbedded, describeKeyword } = require('./source');

const PREFIX = /^(given|when|then|and|but) +/i;
const parsed = new Map(); // file -> { stamp, source }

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

/**
 * Keywords that a file can use, by priority: its own, those of resource files, of libraries, and
 * of BuiltIn. Returns functions, as libraries are slow to load the first time. Libraries that take
 * longer than `limit` milliseconds are left out, which `onSkipped` is told about.
 */
function keywordTiers(main, settings, report, limit, onSkipped) {
  const sources = withResources(main, settings);
  const inSource = ({ file, source }) => source.blocks.filter(({ isKeyword }) => isKeyword)
    .map((block) => ({
      ...block.name, ...describeKeyword(block), name: block.name.text, file,
      owner: path.basename(file, path.extname(file)),
    }));
  const inLibraries = async (libraries) => {
    const unique = new Map(); // A library may be imported in many files.
    await Promise.all(libraries.map(async ({ imported, item }) => {
      const reading = readLibrary(imported, item, main, settings, report);
      const info = await (limit ? withLimit(reading, limit, onSkipped) : reading);
      const owner = info && (imported.alias || info.name);
      for (const { name, source, line, args, doc } of info ? info.keywords : []) {
        unique.set(`${owner}.${name}:${source}`, {
          name, owner, args, doc, format: info.format, file: source, line: Math.max(line, 1) - 1,
        });
      }
    }));
    return [...unique.values()];
  };
  return [
    () => inSource(main),
    () => sources.slice(1).flatMap(inSource),
    () => inLibraries(sources.flatMap((item) => item.source.imports
      .filter(({ kind }) => kind === 'library').map((imported) => ({ imported, item })))),
    () => inLibraries([{ imported: { name: { text: 'BuiltIn' }, args: [] }, item: main }]),
  ];
}

function withLimit(promise, limit, onSkipped) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => { onSkipped(); resolve(undefined); }, limit);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Keywords that a call may mean: several if the name is ambiguous. */
async function findKeyword(call, tiers) {
  const names = PREFIX.test(call) ? [call, call.replace(PREFIX, '')] : [call];
  for (const tier of tiers) {
    const keywords = await tier();
    for (const matches of [(a, b) => normalize(a) === normalize(b), matchesEmbedded]) {
      for (const name of names) {
        const found = keywords.filter((keyword) => matches(keyword.name, name)
          || matches(`${keyword.owner}.${keyword.name}`, name));
        if (found.length) {
          return found;
        }
      }
    }
  }
  return [];
}

module.exports = {
  PREFIX, readSettings, withResources, findFile, readLibrary, keywordTiers, findKeyword,
};
