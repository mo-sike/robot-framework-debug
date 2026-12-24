'use strict';

const path = require('path');
const vscode = require('vscode');
const { forgetFailures } = require('./libraries');
const {
  PREFIX, readSettings, withResources, checkImport, checkRobot, keywordTiers, readSource,
} = require('./project');
const {
  normalize, parseSource, keywordCells, calledKeywords, matchesEmbedded,
} = require('./source');

const DELAY = 700; // Milliseconds after the last change
const MAX_SUITES = 500; // To search for the users of a resource file
const EXCLUDED = '**/{node_modules,.venv,venv,site-packages}/**';
const RUNTIME_IMPORT = /^(builtin\.)?import(library|resource)$/;

/** Warns about keywords and imports that do not exist, but only when that is certain. */
function registerDiagnostics(context, report) {
  const collection = vscode.languages.createDiagnosticCollection('robotDebug');
  const timers = new Map(); // URI -> timer
  const isChecked = ({ languageId, uri }) => languageId === 'robotframework' && uri.scheme === 'file';

  const check = async (document) => {
    const { version } = document;
    const problems = vscode.workspace.getConfiguration('robotDebug', document.uri).get('warnings')
      ? await findProblems(document, report) : [];
    if (!document.isClosed && document.version === version) {
      collection.set(document.uri, problems);
    }
  };
  const schedule = (document, delay = DELAY) => {
    if (!isChecked(document)) {
      return;
    }
    const key = document.uri.toString();
    clearTimeout(timers.get(key));
    timers.set(key, setTimeout(() => {
      timers.delete(key);
      check(document).catch((error) => report(`Cannot check ${document.fileName}: ${error.stack}`));
    }, delay));
  };
  const scheduleAll = () => vscode.workspace.textDocuments.forEach((document) => schedule(document));

  context.subscriptions.push(
    collection,
    { dispose: () => timers.forEach((timer) => clearTimeout(timer)) },
    vscode.workspace.onDidOpenTextDocument((document) => schedule(document, 0)),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => (
      contentChanges.length && schedule(document))),
    vscode.workspace.onDidCloseTextDocument(({ uri }) => {
      clearTimeout(timers.get(uri.toString()));
      timers.delete(uri.toString());
      collection.delete(uri);
    }),
    // Other files may use what was saved, created or removed.
    vscode.workspace.onDidSaveTextDocument(({ fileName }) => {
      if (/\.(robot|resource|py)$/i.test(fileName)) {
        forgetFailures();
        scheduleAll();
      }
    }),
    vscode.workspace.onDidCreateFiles(scheduleAll),
    vscode.workspace.onDidDeleteFiles(scheduleAll),
    vscode.workspace.onDidRenameFiles(scheduleAll),
    vscode.window.onDidChangeActiveTextEditor((editor) => editor && schedule(editor.document)),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('robotDebug') || event.affectsConfiguration('launch')) {
        forgetFailures();
        scheduleAll();
      }
    }),
  );
  vscode.workspace.textDocuments.forEach((document) => schedule(document, 0));
}

async function findProblems(document, report) {
  const main = { file: document.uri.fsPath, source: parseSource(document.getText()) };
  if (!await checkRobot(readSettings(document.uri), report)) {
    return []; // Without Robot Framework everything would look wrong.
  }
  const settings = readSettings(document.uri);
  const { problems, known, names } = await inspect(main, settings, report);
  let unknown = known ? main.source.statements
    .flatMap((statement) => calledKeywords(statement, main.source))
    .filter(({ text }) => !known(text)) : [];
  if (unknown.length && document.fileName.toLowerCase().endsWith('.resource')) {
    unknown = await unknownToSuites(unknown, main.file, settings, report);
  }
  return [
    ...problems.map(({ cell, message }) => toDiagnostic(cell, message)),
    ...unknown.map((cell) => {
      const similar = closest(cell.text.replace(PREFIX, ''), names);
      return toDiagnostic(cell, `No keyword with name '${cell.text}' found.`
        + (similar ? ` Did you mean '${similar}'?` : ''));
    }),
  ];
}

function toDiagnostic({ line, start, end }, message) {
  const diagnostic = new vscode.Diagnostic(
    new vscode.Range(line, start, line, end), message, vscode.DiagnosticSeverity.Warning);
  diagnostic.source = 'Robot Framework';
  return diagnostic;
}

/**
 * Wrong imports of a file, and a function that tells whether a keyword is known there. There is no
 * such function when some keywords cannot be found out, e.g. those of a library that is missing.
 */
async function inspect(main, settings, report) {
  const problems = [];
  const sources = withResources(main, settings);
  let isCertain = sources.every(({ source }) => source.isClear);
  await Promise.all(sources.flatMap((item) => item.source.imports.map(async (imported) => {
    const { isComplete, message } = await checkImport(imported, item, main, settings, report);
    isCertain &&= isComplete;
    if (message && item === main) {
      problems.push({ cell: imported.name, message });
    }
  })));
  isCertain &&= !sources.some(({ source }) => source.statements.some((statement) => (
    keywordCells(statement).some(({ text }) => RUNTIME_IMPORT.test(normalize(text))))));
  if (!isCertain) {
    return { problems };
  }
  const tiers = keywordTiers(main, settings, report);
  const keywords = (await Promise.all(tiers.map((tier) => tier()))).flat();
  const exact = new Set();
  const embedded = [];
  for (const { name, owner } of keywords) {
    for (const full of [name, `${owner}.${name}`]) {
      exact.add(normalize(full));
      if (full.includes('${')) {
        embedded.push(full);
      }
    }
  }
  const isKnown = (call) => exact.has(normalize(call))
    || embedded.some((name) => matchesEmbedded(name, call));
  return {
    problems,
    names: keywords.map(({ name }) => name),
    known: (call) => isKnown(call) || (PREFIX.test(call) && isKnown(call.replace(PREFIX, ''))),
  };
}

/**
 * A resource file can also use keywords that only the suites importing it have. Returns the calls
 * that are unknown in all of those suites, or nothing if that is not certain.
 */
async function unknownToSuites(calls, file, settings, report) {
  const suites = await vscode.workspace.findFiles('**/*.robot', EXCLUDED, MAX_SUITES + 1);
  if (suites.length > MAX_SUITES) {
    return [];
  }
  let unknown = calls;
  let isUsed = false;
  const isFile = (other) => path.relative(other, file) === '';
  for (const { fsPath } of suites) {
    await new Promise(setImmediate); // Let others run in between.
    const source = readSource(fsPath);
    if (!source || !source.imports.some(({ kind }) => kind === 'resource')) {
      continue;
    }
    const suite = { file: fsPath, source };
    const sources = withResources(suite, settings);
    if (!sources.some((item) => isFile(item.file))) {
      const name = path.basename(file).toLowerCase();
      if (sources.some((item) => item.source.imports.some(({ kind, name: { text } }) => (
        kind === 'resource' && text.toLowerCase().endsWith(name))))) {
        return []; // Maybe this file, but the path is not known
      }
      continue;
    }
    isUsed = true;
    const { known } = await inspect(suite, settings, report);
    unknown = known ? unknown.filter(({ text }) => !known(text)) : [];
    if (!unknown.length) {
      return [];
    }
  }
  return isUsed ? unknown : [];
}

/** The most similar name, if it is likely to be a typing mistake. */
function closest(call, names) {
  const wanted = normalize(call);
  let best;
  if (wanted.length < 3) {
    return undefined;
  }
  let limit = Math.min(3, Math.max(1, Math.floor(wanted.length / 4))) + 1;
  for (const name of names) {
    const other = normalize(name);
    if (Math.abs(other.length - wanted.length) < limit) {
      const distance = editDistance(wanted, other);
      if (distance < limit) {
        limit = distance;
        best = name;
      }
    }
  }
  return best;
}

/** How many letters to add, remove, replace, or swap with the next one. */
function editDistance(a, b) {
  let beforePrevious;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let row = 1; row <= a.length; row++) {
    const current = [row];
    for (let column = 1; column <= b.length; column++) {
      let distance = Math.min(previous[column] + 1, current[column - 1] + 1,
        previous[column - 1] + (a[row - 1] === b[column - 1] ? 0 : 1));
      if (row > 1 && column > 1 && a[row - 1] === b[column - 2] && a[row - 2] === b[column - 1]) {
        distance = Math.min(distance, beforePrevious[column - 2] + 1);
      }
      current.push(distance);
    }
    beforePrevious = previous;
    previous = current;
  }
  return previous[b.length];
}

module.exports = { registerDiagnostics };
