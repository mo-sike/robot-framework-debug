'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const SCRIPT = path.join(__dirname, '..', 'python', 'library_info.py');
const TIMEOUT = 20000;
const RETRY_AFTER = 15000; // For libraries that could not be loaded
const cache = new Map();

/**
 * Where the keywords of a library are: { name, source, line, format, path, isPartial, keywords },
 * where a keyword is { name, source, line, doc, args: [{ name, kind, default, named }] }.
 * Returns { info }, or { error } if it cannot be imported, which `report` is told about. There is
 * no error either if it is not known whether it can, e.g. when it took too long.
 */
async function libraryInfo({ python, cwd, searchPath, name, args }, report) {
  const key = JSON.stringify([python, cwd, searchPath, name, args]);
  let entry = cache.get(key);
  if (!entry || !await isCurrent(entry)) {
    entry = { loaded: load(python, cwd, { searchPath, name, args }, report), time: Date.now() };
    cache.set(key, entry);
  }
  return entry.loaded;
}

/** Try failed libraries again: they may have been fixed. */
function forgetFailures() {
  for (const [key, { loaded }] of cache) {
    loaded.then(({ info }) => {
      if (!info && cache.has(key) && cache.get(key).loaded === loaded) {
        cache.delete(key);
      }
    });
  }
}

async function isCurrent({ loaded, time }) {
  const { info, stamps } = await loaded;
  return info ? stamps.every(([file, stamp]) => stampOf(file) === stamp)
    : Date.now() - time < RETRY_AFTER;
}

function stampOf(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

function load(python, cwd, request, report) {
  return new Promise((resolve) => {
    // A process of its own: importing a library runs its code, and it may have been edited.
    const child = spawn(python, ['-u', SCRIPT], { cwd, windowsHide: true });
    let output = '';
    let errors = '';
    const timer = setTimeout(() => {
      errors = `It took longer than ${TIMEOUT / 1000} seconds.`;
      child.kill();
      finish();
    }, TIMEOUT);
    let finished = false;
    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      let info;
      try {
        info = JSON.parse(output);
      } catch {
        report(`Cannot read library ${request.name}: ${
          errors.trim() || 'Python ended without a result.'}`);
        resolve({});
        return;
      }
      if (info.error) {
        report(`Cannot read library ${request.name}: ${info.error}`);
        resolve({ error: info.error });
        return;
      }
      const files = new Set([info.source, ...info.keywords.map(({ source }) => source)]);
      resolve({ info, stamps: [...files].filter(Boolean).map((file) => [file, stampOf(file)]) });
    };
    child.stdout.setEncoding('utf8').on('data', (data) => { output += data; });
    child.stderr.setEncoding('utf8').on('data', (data) => { errors = (errors + data).slice(-2000); });
    child.on('error', (error) => { errors = error.message; finish(); });
    child.on('close', finish);
    child.stdin.on('error', () => {}).end(JSON.stringify(request));
  });
}

module.exports = { libraryInfo, forgetFailures };
