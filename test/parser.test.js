'use strict';
const assert = require('assert');
const test = require('node:test');
const { findTests, variableAt, escapePattern } = require('../src/parser');

test('finds tests only in test sections', () => {
  const text = '*** Settings ***\nLibrary  X\n*** Test Cases ***\n# note\nFirst Test\n    Log    a\n\n'
    + 'Second    Log    inline\n*** Keywords ***\nMy Keyword\n    Log    b\n*** Tasks ***\r\nA Task\r\n    Log    c\r\n';
  assert.deepStrictEqual(findTests(text), [
    { name: 'First Test', line: 4, endLine: 5 },
    { name: 'Second', line: 7, endLine: 7 },
    { name: 'A Task', line: 12, endLine: 13 },
  ]);
});

test('finds the variable under the cursor', () => {
  const line = 'Log  ${user}[name] and ${a ${b}} plain';
  const at = (column) => {
    const found = variableAt(line, column);
    return found && line.slice(found.start, found.end);
  };
  assert.strictEqual(at(8), '${user}[name]');
  assert.strictEqual(at(14), '${user}[name]');
  assert.strictEqual(at(24), '${a ${b}}');
  assert.strictEqual(at(28), '${b}');
  assert.strictEqual(at(0), undefined);
  assert.strictEqual(at(35), undefined);
});

test('escapes glob characters', () => {
  assert.strictEqual(escapePattern('Is [a] *ok*?'), 'Is [[]a] [*]ok[*][?]');
});
