import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function collect(directory) {
  const output = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) output.push(...collect(fullPath));
    else if (entry.isFile() && fullPath.endsWith('.js')) output.push(fullPath);
  }
  return output;
}

export function syntaxCheckFailureOutput(file, result) {
  if (result.error) {
    const error = result.error;
    const message = error.message || String(error);
    const code = error.code && !String(message).includes(error.code) ? ` (${error.code})` : '';
    const logs = [result.stderr, result.stdout].filter(Boolean).join('');
    return `Syntax check could not run for ${file}: ${message}${code}\n${logs}`;
  }
  if (result.stderr || result.stdout) return result.stderr || result.stdout;
  const signal = result.signal ? ` (signal ${result.signal})` : '';
  return `Syntax check failed: ${file}${signal}\n`;
}

export function checkJavaScriptFiles({ files, spawn = spawnSync } = {}) {
  const targets = files ?? ['index.js', ...collect('src'), ...collect('tests')];
  for (const file of targets) {
    const result = spawn(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (result.error || result.status !== 0) {
      return {
        ok: false,
        file,
        output: syntaxCheckFailureOutput(file, result),
        exitCode: result.status || 1,
      };
    }
  }
  return { ok: true, count: targets.length };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const outcome = checkJavaScriptFiles();
  if (!outcome.ok) {
    process.stderr.write(outcome.output);
    process.exit(outcome.exitCode);
  }
  console.log(`JavaScript syntax check passed (${outcome.count} files).`);
}
