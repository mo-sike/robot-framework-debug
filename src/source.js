'use strict';

const { sectionOf, variablesIn } = require('./parser');

const ASSIGNMENT = /^([$@&]\{.*\})(\[.*\])?\s?=?$/;
const IMPORT = /^(library|resource|variables)$/i;
const SETTING_KEYWORD = /^((suite|test|task) (setup|teardown|template)|\[(setup|teardown|template)\])$/i;
// BuiltIn keywords that run the keywords they get as arguments
const RUNNERS = /^(builtin\.)?(runkeyword.*|waituntilkeywordsucceeds|repeatkeyword)$/;
// How many arguments these have before the name of the keyword that they run
const NAME_POSITION = {
  runkeyword: 0, runkeywordandcontinueonfailure: 0, runkeywordandignoreerror: 0,
  runkeywordandreturn: 0, runkeywordandreturnstatus: 0, runkeywordandwarnonfailure: 0,
  runkeywordifalltestspassed: 0, runkeywordifanytestsfailed: 0, runkeywordiftestfailed: 0,
  runkeywordiftestpassed: 0, runkeywordiftimeoutoccurred: 0, runkeywordandexpecterror: 1,
  runkeywordandreturnif: 1, runkeywordunless: 1, repeatkeyword: 1, waituntilkeywordsucceeds: 2,
};
const SETTERS = /^(builtin\.)?set(local|test|task|suite|global)variable$/;

/** Like Robot: ignores case, spaces and underscores. */
const normalize = (name) => name.toLowerCase().replace(/[\s_]/g, '');

/** Cells of a line, without comments: [{ text, line, start, end }]. */
function cellsOf(content, line) {
  const cells = [...content.matchAll(/[^\s](?:[^\t ]| (?=[^\t ]))*/g)].map((match) => (
    { text: match[0], line, start: match.index, end: match.index + match[0].length }));
  const comment = cells.findIndex(({ text }) => text.startsWith('#'));
  return comment < 0 ? cells : cells.slice(0, comment);
}

/**
 * Parse a .robot or .resource file. Statements include their `...` continuation lines.
 * Returns { statements: [{ section, block, cells }], blocks, variables, imports }, where a block
 * is a test or keyword: { name, isKeyword, statements }. `isClear` is false if the file has parts
 * that are not understood: other languages than English, or cells separated with pipes.
 */
function parseSource(text) {
  const result = { statements: [], blocks: [], variables: [], imports: [], isClear: true };
  let section = '';
  let block;
  let statement;
  text.replace(/^\uFEFF/, '').split(/\r?\n/).forEach((content, line) => {
    const header = sectionOf(content);
    if (/^(\||language:)/i.test(content)
      || (header === '' && !/^\*+\s*comments?\b/i.test(content))) {
      result.isClear = false;
    }
    if (header !== undefined) {
      section = header;
      block = statement = undefined;
      return;
    }
    let cells = cellsOf(content, line);
    if (!section || !cells.length) {
      return;
    }
    if (cells[0].text === '...') {
      if (statement) {
        statement.cells.push(...cells.slice(1));
      }
      return;
    }
    if ((section === 'tests' || section === 'keywords') && !/^\s/.test(content)) {
      block = { name: cells[0], isKeyword: section === 'keywords', statements: [] };
      result.blocks.push(block);
      statement = undefined;
      cells = cells.slice(1);
      if (!cells.length) {
        return;
      }
    }
    statement = { section, block, cells };
    result.statements.push(statement);
    if (block) {
      block.statements.push(statement);
    }
  });
  result.template = result.statements.find(({ section: where, cells }) => where === 'settings'
    && /^(test|task) template$/i.test(cells[0].text));
  for (const { section: where, cells } of result.statements) {
    if (where === 'variables') {
      result.variables.push({ ...cells[0], values: cells.slice(1).map((cell) => cell.text) });
    } else if (where === 'settings' && IMPORT.test(cells[0].text) && cells[1]) {
      result.imports.push(parseImport(cells));
    }
  }
  return result;
}

function parseImport([setting, name, ...rest]) {
  const alias = rest.findIndex(({ text }) => text === 'AS' || text === 'WITH NAME');
  return {
    kind: setting.text.toLowerCase(),
    name,
    args: (alias < 0 ? rest : rest.slice(0, alias)).map(({ text }) => text),
    alias: alias < 0 || !rest[alias + 1] ? undefined : rest[alias + 1].text,
  };
}

/** Cells of a statement that are, or may be, names of keywords. */
function keywordCells(statement) {
  return callsIn(statement).flatMap(withArguments);
}

/** Keyword calls of a statement: the cells of a name and its arguments. An inline IF has many. */
function callsIn({ section, block, cells }) {
  if (section === 'settings' || /^\[/.test(cells[0].text)) {
    return SETTING_KEYWORD.test(cells[0].text) ? [cells.slice(1)] : [];
  }
  if (!block) {
    return [];
  }
  let first = 0;
  while (cells[first] && ASSIGNMENT.test(cells[first].text)) {
    first++;
  }
  const call = cells.slice(first);
  if (!call.length) {
    return [];
  }
  if (call[0].text !== 'IF') {
    return /^(FOR|WHILE|TRY|EXCEPT|FINALLY|ELSE|ELSE IF|END|RETURN|VAR|GROUP|BREAK|CONTINUE)$/
      .test(call[0].text) ? [] : [call];
  }
  const found = []; // Inline IF
  let start = 2;
  for (let index = 2; index <= call.length; index++) {
    const text = call[index] && call[index].text;
    if (text === undefined || text === 'ELSE' || text === 'ELSE IF') {
      found.push(call.slice(start, index));
      start = index + (text === 'ELSE' ? 1 : 2);
    }
  }
  return found;
}

function withArguments(call) {
  return call.length && RUNNERS.test(normalize(call[0].text)) ? call : call.slice(0, 1);
}

/** Cells that certainly are names of keywords, unlike some that `keywordCells` returns. */
function calledKeywords(statement, source) {
  const { section, block, cells } = statement;
  const isSetting = section === 'settings' || cells[0].text.startsWith('[');
  if (!isSetting && block && !block.isKeyword && hasTemplate(block, source)) {
    return []; // Data for the template
  }
  return callsIn(statement).flatMap(certainKeywords).filter(({ text }) => (
    // Names with variables are known only when tests are run.
    !/[$@&%]\{|\u00a0/.test(text) && !/^(none|\\|:.*|\w+=.*)$/i.test(text)));
}

function certainKeywords(call) {
  if (!call.length) {
    return [];
  }
  const name = normalize(call[0].text).replace(/^builtin\./, '');
  const args = call.slice(1);
  let nested = [];
  if (name === 'runkeywords') {
    nested = args.some(({ text }) => text === 'AND')
      ? splitAt(args, /^AND$/) : args.map((cell) => [cell]);
  } else if (name === 'runkeywordif') {
    nested = splitAt(args, /^ELSE( IF)?$/).map((part) => (
      part.separator === 'ELSE' ? part : part.slice(1)));
  } else if (name in NAME_POSITION) {
    nested = [args.slice(NAME_POSITION[name])];
  }
  // A list variable may stand for many arguments, and then the positions are not known.
  return [call[0], ...(args.some(({ text }) => text.startsWith('@{')) ? []
    : nested.flatMap(certainKeywords))];
}

function splitAt(cells, separator) {
  const parts = [[]];
  for (const cell of cells) {
    if (separator.test(cell.text)) {
      parts.push(Object.assign([], { separator: cell.text }));
    } else {
      parts[parts.length - 1].push(cell);
    }
  }
  return parts;
}

function hasTemplate(block, source) {
  const own = block.statements.find(({ cells }) => /^\[template\]$/i.test(cells[0].text));
  const template = own || source.template;
  return Boolean(template && template.cells[1] && template.cells[1].text.toUpperCase() !== 'NONE');
}

/** Variables that a statement creates: [{ text, line, start, end, shared }]. */
function createdVariables({ block, cells }) {
  if (!block) {
    return [];
  }
  const [first, ...rest] = cells;
  const isVariable = ({ text }) => /^[$@&]\{/.test(text);
  if (/^\[arguments\]$/i.test(first.text)) {
    return rest.filter(isVariable);
  }
  if (first.text === 'FOR') {
    return rest.slice(0, rest.findIndex(({ text }) => /^IN( |$)/.test(text))).filter(isVariable);
  }
  if (first.text === 'VAR') {
    const shared = rest.some(({ text }) => /^scope=(?!local)/i.test(text));
    return rest.slice(0, 1).map((cell) => ({ ...cell, shared }));
  }
  if (first.text === 'EXCEPT') {
    return rest.filter((cell, index) => index && rest[index - 1].text === 'AS');
  }
  const found = [];
  for (const cell of cells) {
    if (!ASSIGNMENT.test(cell.text)) {
      break;
    }
    found.push(cell);
  }
  const call = cells.slice(found.length);
  if (call.length > 1 && SETTERS.test(normalize(call[0].text))) {
    found.push({ ...call[1], shared: true });
  }
  return found;
}

/** Variables of a test or keyword: also those in a name with embedded arguments. */
function blockVariables({ name, isKeyword, statements }) {
  const embedded = isKeyword ? variablesIn(name.text.replace(/(\$\{[^:{}]+):(?:[^{}]|\{[^{}]*\})*\}/g,
    (all, start) => `${start}}`.padEnd(all.length))) : [];
  return [
    ...embedded.map(({ name: text, start, end }) => (
      { text, line: name.line, start: name.start + start, end: name.start + end })),
    ...statements.flatMap(createdVariables),
  ];
}

/** Arguments and documentation of a user keyword, in the form that library_info.py gives. */
function describeKeyword({ statements }) {
  const setting = (pattern) => {
    const found = statements.find(({ cells }) => pattern.test(cells[0].text));
    return found ? found.cells.slice(1) : [];
  };
  const args = [];
  for (const { text } of setting(/^\[arguments\]$/i)) {
    const [, kind, name, value] = /^([$@&])\{([^{}]*)\}(?:=(.*))?$/.exec(text) || [];
    if (name) {
      args.push({
        name: name.split(': ')[0], kind: { $: '', '@': '*', '&': '**' }[kind],
        default: value ?? null, named: kind === '$',
      });
    }
  }
  const lines = new Map();
  for (const { text, line } of setting(/^\[documentation\]$/i)) {
    lines.set(line, lines.has(line) ? `${lines.get(line)} ${text}` : text);
  }
  return { args, doc: [...lines.values()].join('\n').replace(/\\n/g, '\n'), format: 'ROBOT' };
}

/** Name without decoration, e.g. `x` of `${x} =`, `${x: int}`, `$x`, `${x}[0]` or `${x}=default`. */
function variableName(text) {
  const match = /^\\?[$@&]\{?([^{}]*)/.exec(text);
  return match ? normalize(match[1].split(': ')[0]) : '';
}

/** Whether a call, e.g. `Given user logs in`, matches a keyword name with embedded arguments. */
function matchesEmbedded(name, call) {
  if (!/\$\{[^}]+\}/.test(name)) {
    return false;
  }
  const pattern = name.split(/\$\{(?:[^{}]|\{[^{}]*\})+\}/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[\s_]+/g, '[\\s_]*'))
    .join('.+?');
  return new RegExp(`^${pattern}$`, 'i').test(call);
}

module.exports = {
  normalize, parseSource, keywordCells, calledKeywords, hasTemplate, createdVariables, blockVariables, describeKeyword,
  variableName, matchesEmbedded,
};
