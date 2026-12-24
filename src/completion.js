'use strict';

const vscode = require('vscode');
const { signature, toMarkdown } = require('./docs');
const {
  PREFIX, readSettings, withResources, keywordTiers, findKeyword,
} = require('./project');
const {
  normalize, parseSource, keywordCells, createdVariables, blockVariables, variableName,
} = require('./source');

const LANGUAGE = 'robotframework';
const LIMIT = 2500; // Milliseconds to wait for a library before showing the others
const CURSOR = '\u0001';
const OPEN_VARIABLE = /(?<!\\)(?:([$@&%])(?:\{[^{}]*)?|\$\w+)$/;
const CONTROL = ['FOR', 'WHILE', 'IF', 'ELSE IF', 'ELSE', 'TRY', 'EXCEPT', 'FINALLY', 'END', 'VAR',
  'RETURN', 'BREAK', 'CONTINUE'];
const TEST_SETTINGS = ['Documentation', 'Tags', 'Setup', 'Teardown', 'Template', 'Timeout'];
const KEYWORD_SETTINGS = ['Arguments', 'Documentation', 'Tags', 'Setup', 'Teardown', 'Timeout'];
const SETTINGS = ['Library', 'Resource', 'Variables', 'Documentation', 'Keyword Tags'];
const SUITE_SETTINGS = ['Metadata', 'Suite Setup', 'Suite Teardown', 'Test Setup', 'Test Teardown',
  'Test Template', 'Test Timeout', 'Test Tags'];
const BUILT_IN = `$TEST_NAME @TEST_TAGS $TEST_DOCUMENTATION $TEST_STATUS $TEST_MESSAGE
  $PREV_TEST_NAME $PREV_TEST_STATUS $PREV_TEST_MESSAGE $SUITE_NAME $SUITE_SOURCE
  $SUITE_DOCUMENTATION &SUITE_METADATA $SUITE_STATUS $SUITE_MESSAGE $KEYWORD_STATUS
  $KEYWORD_MESSAGE $LOG_LEVEL $OUTPUT_DIR $OUTPUT_FILE $LOG_FILE $REPORT_FILE $DEBUG_FILE
  $CURDIR $EXECDIR $TEMPDIR $EMPTY $SPACE $True $False $None $/ $: $\\n`.split(/\s+/);

/** Suggestions while typing, and help when hovering over a keyword. */
function registerCompletion(context, report) {
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(LANGUAGE, {
      provideCompletionItems: (document, position) => complete(document, position, report),
    }, '$', '@', '&', '%', '{', '[', '.', '*'),
    vscode.languages.registerHoverProvider(LANGUAGE, {
      provideHover: (document, position) => hover(document, position, report),
    }),
  );
}

async function complete(document, position, report) {
  const line = document.lineAt(position.line).text;
  const before = line.slice(0, position.character);
  const range = (length, closing) => new vscode.Range(
    position.line, position.character - length, position.line,
    // The editor may have added the closing bracket.
    position.character + (closing && line[position.character] === closing ? 1 : 0));
  const isResource = document.fileName.toLowerCase().endsWith('.resource');
  if (/^\*[*\s\w]*$/.test(before)) {
    const sections = ['Settings', 'Variables', ...(isResource ? [] : ['Test Cases', 'Tasks']),
      'Keywords'];
    return simpleItems(sections.map((name) => `*** ${name} ***`), 'Module',
      new vscode.Range(position.line, 0, position.line, line.length));
  }

  // Parse the file with a mark at the cursor: that also tells the place when nothing is typed yet.
  const offset = document.offsetAt(position);
  const text = document.getText();
  const main = {
    file: document.uri.fsPath,
    source: parseSource(text.slice(0, offset) + CURSOR + text.slice(offset)),
  };
  const statement = main.source.statements.find(({ cells }) => cells.some(isMarked));
  if (!statement) {
    return undefined; // In a comment, or in the name of a test or keyword
  }
  const { section, block, cells } = statement;
  const index = cells.findIndex(isMarked);
  const typed = cells[index].text.split(CURSOR)[0];
  const settings = readSettings(document.uri);

  const variable = OPEN_VARIABLE.exec(typed);
  if (variable) {
    return section === 'variables' && index === 0 ? undefined : variableItems(
      variable[0], statement, main, settings, range(variable[0].length, variable[0][1] === '{' && '}'));
  }
  if (section === 'settings' && index === 0) {
    return cells[0].start ? undefined : simpleItems(
      isResource ? SETTINGS : [...SETTINGS, ...SUITE_SETTINGS], 'Property', range(typed.length));
  }
  if (block && index === 0 && typed.startsWith('[')) {
    return simpleItems((block.isKeyword ? KEYWORD_SETTINGS : TEST_SETTINGS).map((name) => `[${name}]`),
      'Property', range(typed.length, ']'));
  }
  if (block && !block.isKeyword && !cells[0].text.startsWith('[') && hasTemplate(block, main)) {
    return undefined; // Data for the template
  }

  const names = keywordCells(statement);
  let skipped = false;
  const tiers = keywordTiers(main, settings, report, LIMIT, () => { skipped = true; });
  const items = [];
  const current = names.indexOf(cells[index]);
  if (current < 0 || (current > 0 && !typed)) {
    items.push(...await argumentItems(cells, index, names, typed, tiers, range(typed.length)));
  }
  if (current >= 0 && (current === 0 || typed)) {
    const prefix = PREFIX.exec(typed);
    items.push(...await keywordItems(
      prefix ? typed.slice(prefix[0].length) : typed, tiers, prefix, range));
    if (block && index === 0 && !prefix) {
      items.push(...simpleItems(CONTROL, 'Keyword', range(typed.length)));
    }
  }
  // Incomplete: ask again at the next key, when the libraries may have been loaded.
  return new vscode.CompletionList(items, skipped);
}

function isMarked({ text }) {
  return text.includes(CURSOR);
}

function simpleItems(labels, kind, range) {
  return labels.map((label, index) => {
    const item = new vscode.CompletionItem(label, vscode.CompletionItemKind[kind]);
    item.range = range;
    item.sortText = `5 ${String(index).padStart(3, '0')}`;
    return item;
  });
}

function hasTemplate(block, { source }) {
  const own = block.statements.find(({ cells }) => /^\[template\]$/i.test(cells[0].text));
  const template = own || source.statements.find(({ section, cells }) => section === 'settings'
    && /^(test|task) template$/i.test(cells[0].text));
  return Boolean(template && template.cells[1] && template.cells[1].text.toUpperCase() !== 'NONE');
}

/** Like in the Debug Console: keywords hidden by others are only suggested with their owner. */
async function keywordItems(typed, tiers, prefix, range) {
  const loaded = await Promise.all(tiers.map((tier) => tier()));
  const byName = new Map();
  loaded.forEach((keywords, tier) => keywords.forEach((keyword) => {
    const name = normalize(keyword.name);
    if (!name.includes(CURSOR)) {
      byName.set(name, [...(byName.get(name) || []), { ...keyword, tier }]);
    }
  }));
  const items = [];
  for (const same of byName.values()) {
    const best = Math.min(...same.map(({ tier }) => tier));
    const isUnique = same.filter(({ tier }) => tier === best).length === 1;
    for (const keyword of same) {
      const isPlain = isUnique && keyword.tier === best;
      const names = isPlain ? [keyword.name] : [];
      if (keyword.tier > 0 && (!isPlain || typed.includes('.'))) {
        names.push(`${keyword.owner}.${keyword.name}`);
      }
      for (const name of names) {
        items.push(keywordItem(name, keyword, range(typed.length)));
      }
    }
  }
  return items;
}

function keywordItem(name, keyword, range) {
  const args = signature(keyword.args);
  const item = new vscode.CompletionItem(
    { label: name, detail: args && ` (${args})`, description: keyword.owner },
    vscode.CompletionItemKind.Function);
  if (/\$\{[^{}]+\}/.test(name)) { // Embedded arguments are to be filled in.
    item.insertText = new vscode.SnippetString();
    name.split(/(\$\{(?:[^{}]|\{[^{}]*\})+\})/).forEach((part, index) => (index % 2
      ? item.insertText.appendPlaceholder(part.slice(2, -1).split(':')[0])
      : item.insertText.appendText(part)));
  }
  item.range = range;
  item.filterText = name;
  item.sortText = `${keyword.tier} ${name.toLowerCase()}`;
  item.documentation = describe(keyword);
  if (/^\*DEPRECATED.*\*/.test(keyword.doc)) {
    item.tags = [vscode.CompletionItemTag.Deprecated];
  }
  return item;
}

function describe({ name, owner, args, doc, format }) {
  return new vscode.MarkdownString()
    .appendCodeblock(`${name}(${signature(args)})`, 'python')
    .appendMarkdown(`*${owner}*\n\n${toMarkdown(doc, format)}`);
}

async function argumentItems(cells, index, names, typed, tiers, range) {
  if (typed.includes('=')) {
    return [];
  }
  const position = cells.findLastIndex((cell, at) => at < index && names.includes(cell));
  if (position < 0) {
    return [];
  }
  const [keyword] = await findKeyword(cells[position].text, tiers);
  const used = new Set(cells.slice(position + 1).map(({ text }) => text.split('=')[0])
    .filter((name) => name !== typed));
  // Enter accepts a suggestion, so while a value is typed offer only what is usually named.
  return (keyword ? keyword.args : [])
    .filter((arg) => arg.named && !used.has(arg.name) && (!typed
      || (arg.default !== null && arg.name.toLowerCase().startsWith(typed.toLowerCase()))))
    .map((arg, order) => {
      const item = new vscode.CompletionItem(`${arg.name}=`, vscode.CompletionItemKind.Property);
      item.detail = arg.default === null ? 'required argument' : `default: ${arg.default}`;
      item.range = range;
      item.sortText = `0 ${String(order).padStart(3, '0')}`;
      return item;
    });
}

function variableItems(typed, statement, main, settings, range) {
  const kind = typed[0];
  if (kind === '%') {
    return simpleItems(Object.keys(process.env).sort().map((name) => `%{${name}}`), 'Variable', range);
  }
  const found = new Map(); // The first one of a name hides the others.
  const add = (order, cell, detail) => {
    const [, type, name] = /^\\?([$@&])\{?([^{}]*)/.exec(cell.text) || [];
    const key = name && variableName(cell.text);
    // Lists and dictionaries can be used as scalars, and dictionaries as lists.
    const fits = kind === '$' || type === kind || (kind === '@' && type === '&');
    if (key && !cell.text.includes(CURSOR) && fits && !found.has(key)) {
      const item = new vscode.CompletionItem(
        `${kind}{${name.split(': ')[0].trim()}}`, vscode.CompletionItemKind.Variable);
      item.detail = detail;
      item.range = range;
      item.sortText = `${order} ${name.toLowerCase()}`;
      found.set(key, item);
    }
  };
  if (statement.block) {
    const { line, start } = statement.cells.find(isMarked);
    blockVariables(statement.block)
      .filter((cell) => cell.line < line || (cell.line === line && cell.start < start))
      .forEach((cell) => add(0, cell, 'local'));
  }
  const sources = withResources(main, settings);
  sources.forEach(({ source }, order) => {
    source.variables.forEach((cell) => add(order ? 2 : 1, cell, cell.values.join('    ')));
    source.statements.flatMap(createdVariables).filter(({ shared }) => shared)
      .forEach((cell) => add(order ? 2 : 1, cell, 'set while running'));
  });
  BUILT_IN.forEach((name) => add(3, { text: `${name[0]}{${name.slice(1)}}` }, 'built-in'));
  return [...found.values()];
}

async function hover(document, { line, character }, report) {
  const main = { file: document.uri.fsPath, source: parseSource(document.getText()) };
  for (const statement of main.source.statements) {
    const cell = statement.cells.find((item) => item.line === line && item.start <= character
      && character < item.end);
    if (cell) {
      if (!keywordCells(statement).includes(cell)) {
        return undefined;
      }
      const found = await findKeyword(
        cell.text, keywordTiers(main, readSettings(document.uri), report));
      return found.length ? new vscode.Hover(
        found.map(describe), new vscode.Range(line, cell.start, line, cell.end)) : undefined;
    }
  }
  return undefined;
}

module.exports = { registerCompletion };
