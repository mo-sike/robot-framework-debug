'use strict';
const assert = require('assert');
const test = require('node:test');
const { parseSuite, variablesIn, variableAt, escapePattern } = require('../src/parser');

test('finds tests only in test sections', () => {
  const text = '*** Settings ***\nLibrary  X\n*** Test Cases ***\n# note\nFirst Test\n    Log    a\n\n'
    + 'Second    Log    inline\n*** Keywords ***\nMy Keyword\n    Log    b\n*** Tasks ***\r\nA Task\r\n    Log    c\r\n';
  assert.deepStrictEqual(parseSuite(text).tests, [
    { name: 'First Test', line: 4, endLine: 5, tags: [] },
    { name: 'Second', line: 7, endLine: 7, tags: [] },
    { name: 'A Task', line: 12, endLine: 13, tags: [] },
  ]);
});

test('finds tags of tests', () => {
  const text = `*** Settings ***
Test Tags       Smoke    two words    # comment
...             more
Library         X
...             not a tag
Default Tags    default

*** Test Cases ***
Defaults
    Log    a
Own
    [Documentation]    x
    [Tags]    own    SMOKE
    ...    own2    robot:skip
    Log    a
    ...    not a tag
Removed
    [Tags]    -smoke    -Inherited
None
    [Tags]    NONE
`;
  const { tests, suiteTags } = parseSuite(text, ['inherited']);
  assert.deepStrictEqual(suiteTags, ['Smoke', 'two words', 'more']);
  assert.deepStrictEqual(Object.fromEntries(tests.map(({ name, tags }) => [name, tags.join()])), {
    Defaults: 'inherited,Smoke,two words,more,default',
    Own: 'inherited,Smoke,two words,more,own,own2',
    Removed: 'two words,more',
    None: 'inherited,Smoke,two words,more',
  });
});

test('finds plain variables on a line', () => {
  const names = (line) => variablesIn(line).map(({ name }) => name);
  assert.deepStrictEqual(names('    ${x} =    Log    ${a b}[0]    @{list}    &{d}'),
    ['${x}', '${a b}', '@{list}', '&{d}']);
  assert.deepStrictEqual(names('    Log    \\${escaped}    %{ENV}    ${{run()}}'), []);
  assert.deepStrictEqual(names('    # ${comment}'), []);
  assert.deepStrictEqual(variablesIn('  ${x}'), [{ name: '${x}', start: 2, end: 6 }]);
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
