'use strict';
const assert = require('node:assert');
const test = require('node:test');
const { signature, toMarkdown } = require('../src/docs');
const { parseSource, describeKeyword, blockVariables, variableName } = require('../src/source');

test('formats documentation', () => {
  assert.strictEqual(toMarkdown('= Title =\nSee ``a *b*`` and `Other` *now*, 2 * 3 * 4.\n| Log | x |\n| ... | y\nThe [https://x.y|site]',
    'ROBOT'),
  '\n**Title**\n\nSee `a *b*` and `Other` **now**, 2 * 3 * 4.\n\n```robotframework\nLog | x\n... | y\n```\nThe [site](https://x.y)');
  assert.strictEqual(toMarkdown('<p>a &lt;b&gt;</p><i>c</i>', 'HTML'), 'a <b>\nc');
  assert.strictEqual(toMarkdown('*x*', 'REST'), '*x*');
});

test('describes user keywords', () => {
  const [block] = parseSource(`*** Keywords ***
Add "\${item:\\w+}" to cart
    [Documentation]    First    line
    ...    second\\nthird
    [Arguments]    \${a}    \${b c}=\${d}    \${e: int}=1    @{f}    \${g}=    &{h}
    \${x} =    Log    1
`).blocks;
  const { args, doc } = describeKeyword(block);
  assert.strictEqual(signature(args), 'a, b c=${d}, e=1, *f, g=, **h');
  assert.deepStrictEqual(args.filter(({ named }) => named).map(({ name }) => name), ['a', 'b c', 'e', 'g']);
  assert.strictEqual(doc, 'First line\nsecond\nthird');
  assert.deepStrictEqual(blockVariables(block).map(({ text }) => variableName(text)),
    ['item', 'a', 'bc', 'e', 'f', 'g', 'h', 'x']);
});
