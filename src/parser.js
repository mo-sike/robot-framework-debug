'use strict';

const SECTION = /^\*+\s*([^*]+?)\s*(\**\s*|\*+.*)$/;
const TEST_SECTION = /^(test cases?|tasks?)$/i;
const SETTING_SECTION = /^settings?$/i;
const KEYWORD_SECTION = /^keywords?$/i;
const VARIABLE_SECTION = /^variables?$/i;
const SUITE_TAGS = /^(test|task|force) tags$/i;

/** The section that a line starts, '' for an unknown one, or undefined for other lines. */
function sectionOf(content) {
  const header = SECTION.exec(content);
  return header ? (TEST_SECTION.test(header[1]) ? 'tests'
    : SETTING_SECTION.test(header[1]) ? 'settings'
      : KEYWORD_SECTION.test(header[1]) ? 'keywords'
        : VARIABLE_SECTION.test(header[1]) ? 'variables' : '') : undefined;
}

/**
 * Find tests and tasks of a file, and the tags it gives to all of them.
 * Returns { tests: [{ name, line, endLine, tags }], suiteTags }, with zero-based lines.
 * `inherited` are the suite tags of `__init__.robot` files in parent folders.
 */
function parseSuite(text, inherited = []) {
  const tests = [];
  const suiteTags = [];
  const defaultTags = [];
  let section = '';
  let tags; // Where tags on a `...` continuation line go
  text.split(/\r?\n/).forEach((content, line) => {
    const header = sectionOf(content);
    if (header !== undefined) {
      section = header === 'tests' || header === 'settings' ? header : '';
      tags = undefined;
      return;
    }
    if (!section || !content.trim() || /^\s*#/.test(content)) {
      return;
    }
    const cells = splitCells(content);
    const isContinuation = cells[0] === '...';
    if (section === 'settings') {
      if (!isContinuation) {
        tags = SUITE_TAGS.test(cells[0]) ? suiteTags
          : /^default tags$/i.test(cells[0]) ? defaultTags : undefined;
      }
      if (tags) {
        tags.push(...cells.slice(1));
      }
      return;
    }
    if (/^[\s|]/.test(content) || isContinuation) {
      const test = tests[tests.length - 1];
      if (test && /^\s/.test(content)) {
        test.endLine = line;
        if (!isContinuation) {
          tags = /^\[tags\]$/i.test(cells[0]) ? (test.tags = []) : undefined;
        }
        if (tags) {
          tags.push(...cells.slice(1));
        }
      }
      return;
    }
    tags = undefined;
    tests.push({ name: cells[0], line, endLine: line });
  });
  for (const test of tests) {
    test.tags = effectiveTags([...inherited, ...suiteTags], test.tags || defaultTags);
  }
  return { tests, suiteTags };
}

function splitCells(content) {
  const cells = content.trim().split(/ {2,}| *\t\s*/);
  const comment = cells.findIndex((cell) => cell.startsWith('#'));
  return comment < 0 ? cells : cells.slice(0, comment);
}

/** Like Robot: ignore case and spaces, `-tag` removes a tag, NONE means no tags. */
function effectiveTags(suiteTags, testTags) {
  const normalize = (tag) => tag.toLowerCase().replace(/ /g, '');
  const removed = new Set(testTags.filter((tag) => /^-./.test(tag))
    .map((tag) => normalize(tag.slice(1))));
  const tags = new Map();
  for (const tag of [...suiteTags, ...testTags]) {
    const key = normalize(tag);
    if (key && key !== 'none' && !/^-./.test(tag) && !key.startsWith('robot:')
        && !removed.has(key) && !tags.has(key)) {
      tags.set(key, tag);
    }
  }
  return [...tags.values()];
}

/** Plain variables on a line, e.g. `${x}` but not `${x + 1}`: [{ name, start, end }]. */
function variablesIn(text) {
  if (/^\s*#/.test(text)) {
    return [];
  }
  return [...text.matchAll(/(?<!\\)[$@&]\{[^${}[\]@&%\\]+\}/g)].map((match) => (
    { name: match[0], start: match.index, end: match.index + match[0].length }));
}

/** Find the variable at a column, e.g. `${user}[name]`. Returns { start, end } or undefined. */
function variableAt(text, column) {
  let found;
  for (let start = 0; start <= column && start < text.length; start++) {
    if (!/^[$@&%]\{/.test(text.slice(start, start + 2)) || text[start - 1] === '\\') {
      continue;
    }
    let end = closing(text, start + 1, '{', '}');
    while (end && text[end] === '[') {
      const next = closing(text, end, '[', ']');
      if (!next) {
        break;
      }
      end = next;
    }
    if (end && column < end) {
      found = { start, end }; // Keep looking: a nested variable is more specific.
    }
  }
  return found;
}

function closing(text, index, open, close) {
  for (let depth = 0; index < text.length; index++) {
    if (text[index] === open) {
      depth++;
    } else if (text[index] === close && --depth === 0) {
      return index + 1;
    }
  }
  return undefined;
}

module.exports = { parseSuite, sectionOf, variablesIn, variableAt };
