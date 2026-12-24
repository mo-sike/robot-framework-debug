'use strict';

/** Arguments as in a Python function, e.g. `locator, *items, timeout=None`. */
function signature(args) {
  return args.map(({ name, kind, default: value }) => (
    kind + name + (value === null ? '' : `=${value}`))).join(', ');
}

/** Documentation of a keyword as Markdown. */
function toMarkdown(doc, format) {
  if (format === 'HTML') {
    return doc.replace(/<(br|\/p|\/li|\/tr)\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  }
  if (format !== 'ROBOT') {
    return doc; // Plain text, or reStructuredText, which is readable as it is
  }
  const lines = [];
  let inTable = false;
  for (const line of doc.split('\n')) {
    const isTable = /^\s*\|( |$)/.test(line);
    if (isTable !== inTable) {
      lines.push(isTable ? '\n```robotframework' : '```');
      inTable = isTable;
    }
    lines.push(isTable ? line.trim().replace(/^\| ?/, '').replace(/ ?\|$/, '') : formatLine(line));
  }
  if (inTable) {
    lines.push('```');
  }
  return lines.join('\n');
}

function formatLine(line) {
  const heading = /^\s*(=+) +(.+?) +\1\s*$/.exec(line);
  if (heading) {
    return `\n**${heading[2]}**\n`;
  }
  return line.split(/(``.+?``|`[^`]+`)/).map((part, index) => (index % 2
    ? `\`${part.replace(/^`+|`+$/g, '')}\``
    : part.replace(/(^|[\s(])\*([^\s*](?:[^*]*[^\s*])?)\*(?=$|[\s).,:;!?])/g, '$1**$2**')
      .replace(/\[([^\]|\s]+)\|([^\]]+)\]/g, '[$2]($1)'))).join('');
}

module.exports = { signature, toMarkdown };
