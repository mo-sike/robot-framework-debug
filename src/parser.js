'use strict';

const SECTION = /^\*+\s*([^*]+?)\s*(\**\s*|\*+.*)$/;
const TEST_SECTION = /^(test cases?|tasks?)$/i;

/** Find tests and tasks. Returns [{ name, line, endLine }] with zero-based lines. */
function findTests(text) {
  const tests = [];
  let inTests = false;
  text.split(/\r?\n/).forEach((content, line) => {
    const section = SECTION.exec(content);
    if (section) {
      inTests = TEST_SECTION.test(section[1]);
      return;
    }
    if (!inTests || !content.trim()) {
      return;
    }
    if (/^[\s#|]|^\.\.\./.test(content)) {
      if (tests.length && /^\s/.test(content)) {
        tests[tests.length - 1].endLine = line;
      }
      return;
    }
    tests.push({ name: content.split(/ {2,}|\t/)[0].trim(), line, endLine: line });
  });
  return tests;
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

/** `--test` takes a glob pattern; make the name match literally. */
function escapePattern(name) {
  return name.replace(/[[*?]/g, '[$&]');
}

module.exports = { findTests, variableAt, escapePattern };
