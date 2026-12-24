'use strict';
const assert = require('node:assert');
const test = require('node:test');
const {
  parseSource, keywordCells, createdVariables, variableName, matchesEmbedded,
} = require('../src/source');

const statements = (text, section = 'Keywords') => parseSource(
  `*** ${section} ***\n${section === 'Settings' ? '' : 'Name\n    '}${text}`).statements;
const texts = (cells) => cells.map((cell) => cell.text);

test('finds names of keywords in a statement', () => {
  const names = (text, section) => texts(keywordCells(statements(text, section)[0]));
  assert.deepStrictEqual(names('Log    Own Keyword'), ['Log']);
  assert.deepStrictEqual(names('${a}    @{b} =    Get It    x'), ['Get It']);
  assert.deepStrictEqual(names('${a}'), []);
  assert.deepStrictEqual(names('Run Keywords    A\n    ...    AND    B'),
    ['Run Keywords', 'A', 'AND', 'B']);
  assert.deepStrictEqual(names('${x} =    IF    $a    A    1    ELSE IF    $b    B    2    ELSE    C'),
    ['A', 'B', 'C']);
  assert.deepStrictEqual(names('IF    $a'), []);
  assert.deepStrictEqual(names('FOR    ${x}    IN    a'), []);
  assert.deepStrictEqual(names('[Setup]    Open It    x'), ['Open It']);
  assert.deepStrictEqual(names('[Tags]    x'), []);
  assert.deepStrictEqual(names('Test Setup    Open It    x', 'Settings'), ['Open It']);
  assert.deepStrictEqual(names('Documentation    x', 'Settings'), []);
});

test('finds variables that a statement creates', () => {
  const created = (text) => createdVariables(statements(text)[0])
    .map(({ text: name, shared }) => variableName(name) + (shared ? ' shared' : ''));
  assert.deepStrictEqual(created('[Arguments]    ${a}    ${b c}=${d}    @{e}    ${f: int}'),
    ['a', 'bc', 'e', 'f']);
  assert.deepStrictEqual(created('${a}    ${b} =    Get It    ${c}'), ['a', 'b']);
  assert.deepStrictEqual(created('FOR    ${i}    ${x}    IN ENUMERATE    @{y}'), ['i', 'x']);
  assert.deepStrictEqual(created('VAR    ${a}    1'), ['a']);
  assert.deepStrictEqual(created('VAR    ${a}    1    scope=SUITE'), ['a shared']);
  assert.deepStrictEqual(created('EXCEPT    x    AS    ${error}'), ['error']);
  assert.deepStrictEqual(created('Set Suite Variable    $a    1'), ['a shared']);
  assert.deepStrictEqual(created('Log    ${a}'), []);
});

test('parses imports and definitions with their positions', () => {
  const source = parseSource('*** Settings ***\nLibrary    A.py    x\n...    y    AS    B\n'
    + 'Resource    r.resource    # note\n*** Variables ***\n${V} =    1\n*** Keywords ***\nOne Two\n    Log    x\n');
  const [library, resource] = source.imports;
  assert.deepStrictEqual([library.kind, library.name.text, library.args, library.alias],
    ['library', 'A.py', ['x', 'y'], 'B']);
  assert.deepStrictEqual(resource.name, { text: 'r.resource', line: 3, start: 12, end: 22 });
  assert.deepStrictEqual(source.blocks.map(({ name }) => name), [{ text: 'One Two', line: 7, start: 0, end: 7 }]);
  assert.deepStrictEqual(source.variables.map(({ text, values }) => [text, values]), [['${V} =', ['1']]]);
});

test('tells which files are not fully understood', () => {
  const isClear = (text) => parseSource(text).isClear;
  assert.ok(isClear('\uFEFF*** Settings ***\n*** Comments ***\n*** Test Cases ***\nA\n    Log    x\n'));
  assert.ok(!isClear('Language: Finnish\n*** Asetukset ***\n'));
  assert.ok(!isClear('*** Avainsanat ***\nA\n    Log    x\n'));
  assert.ok(!isClear('| *** Keywords *** |\n| A | Log | x |\n'));
  assert.strictEqual(parseSource('\uFEFF*** Keywords ***\nA\n    Log    x\n').blocks.length, 1);
});

test('matches embedded arguments', () => {
  assert.ok(matchesEmbedded('Select ${animal:cat|dog} from list', 'select cat from_list'));
  assert.ok(matchesEmbedded('Wait ${n:\\d{2}} s (max)', 'Wait 10 s (max)'));
  assert.ok(!matchesEmbedded('Select ${animal}', 'Select'));
  assert.ok(!matchesEmbedded('Plain', 'Plain'));
});
