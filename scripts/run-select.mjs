import fs from 'node:fs';
import { join } from 'node:path';
import { TextDecoder } from 'node:util';

const inputLimit = 4 * 1024 * 1024;
const outputLimit = 32_000;
const statuses = new Set(['active', 'completed', 'closed-unverified', 'abandoned']);
const usage = "Usage: node scripts/run-select.mjs <id> [--locate '<heading>']";

class SelectionError extends Error {}
function reject(message) {
  throw new SelectionError(message);
}

function scopedStat(root, id) {
  for (const dir of [join(root, '.mdd'), join(root, '.mdd', 'runs')]) {
    if (!fs.lstatSync(dir).isDirectory()) reject('unsafe run directory');
  }
  const stat = fs.lstatSync(join(root, '.mdd', 'runs', `${id}.md`), { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) reject('unsafe run file');
  return stat;
}

function sameFile(a, b) {
  return ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => a[key] === b[key]);
}

function readRun(id) {
  const root = fs.realpathSync(process.cwd());
  const before = scopedStat(root, id);
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(join(root, '.mdd', 'runs', `${id}.md`),
    O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  let bytes;
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) reject('unsafe run file');
    if (!sameFile(before, stat)) reject('run file changed during read');
    if (stat.size > inputLimit) reject('run file exceeds 4 MiB');
    // Bound the descriptor read even if the file grows concurrently.
    bytes = Buffer.alloc(Number(stat.size));
    let count = 0;
    while (count < bytes.length) {
      const read = fs.readSync(fd, bytes, count, bytes.length - count, null);
      if (!read) break;
      count += read;
    }
    if (count !== bytes.length || !sameFile(stat, fs.fstatSync(fd, { bigint: true })) ||
        !sameFile(stat, scopedStat(root, id))) reject('run file changed during read');
  } finally {
    fs.closeSync(fd);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    reject('run file is not valid UTF-8');
  }
}

function frontMatter(lines, id) {
  const opening = lines.next().value?.[0];
  if (!/^\uFEFF?---[ \t]*\r?\n$/.test(opening ?? '')) reject('missing or malformed front matter');
  const fields = new Map();
  let number = 1;
  for (const { 0: raw, index } of lines) {
    number++;
    const line = raw.replace(/\r?\n$/, '');
    if (/^---[ \t]*$/.test(line)) {
      if (fields.get('id') !== id) reject('front matter id is missing or does not match the run id');
      if (!statuses.has(fields.get('status'))) reject('missing or unrecognized front matter status');
      return { end: index + raw.length, number };
    }
    if (/^[ \t]*(?:#.*)?$/.test(line)) continue;
    // The run template uses flat, bare keys. No YAML interpretation or repair.
    const field = /^([a-zA-Z][\w-]*):(?:[ \t]+(.*))?$/.exec(line);
    if (!field) reject('malformed or unsupported front matter field');
    const [, key, value = ''] = field;
    if (key !== 'id' && key !== 'status') continue;
    if (fields.has(key)) reject(`duplicate front matter ${key}`);
    fields.set(key, value.split(/(?:^|[ \t])#/, 1)[0].trim());
  }
  reject('unterminated front matter');
}

function select(text, id, heading) {
  const lines = text.matchAll(/[^\n]*\n|[^\n]+$/g);
  const header = frontMatter(lines, id);
  let number = header.number;
  let fence;
  let now;
  let selected;
  let previous;
  for (const { 0: raw, index } of lines) {
    number++;
    const line = raw.replace(/\r?\n$/, '');
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length &&
          /^[ \t]*$/.test(marker[2])) fence = undefined;
      continue;
    }
    if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = marker[1];
      continue;
    }
    const peer = /^##[ \t]+(?:(\S(?:.*\S)?)[ \t]*)?$/.exec(line);
    if (!peer) continue;
    if (previous) Object.assign(previous, { end: index, last: number - 1 });
    const title = peer[1];
    previous = undefined;
    if (title === undefined) continue;
    if (title === 'Now' || title === heading) {
      previous = { start: index, first: number };
      if (title === 'Now') {
        if (now) reject('ambiguous ## Now');
        now = previous;
      }
      if (title === heading) {
        if (selected) reject('ambiguous requested heading');
        selected = previous;
      }
    }
  }
  if (previous) Object.assign(previous, { end: text.length, last: number });
  if (!now) reject('missing ## Now; use bounded native recovery for legacy runs');
  if (heading !== undefined) {
    if (!selected) reject('missing requested heading');
    return `${selected.first} ${selected.last}\n`;
  }
  if (header.end + now.end - now.start > outputLimit) reject('checkpoint exceeds 32,000 UTF-16 units');
  return text.slice(0, header.end) + text.slice(now.start, now.end);
}

try {
  const args = process.argv.slice(2);
  const [id, option, heading] = args;
  if (args.length !== 1 && (args.length !== 3 || option !== '--locate' ||
      !heading.trim() || heading !== heading.trim() || /[\x00-\x1f\x7f]/.test(heading))) reject(usage);
  if (!/^\d{8}-[a-z0-9][a-z0-9-]*(?![\s\S])/.test(id)) reject('invalid run id');
  process.stdout.write(select(readRun(id), id, heading));
} catch (error) {
  const reason = error instanceof SelectionError ? error.message
    : error.code === 'ENOENT' ? 'run file missing'
    : error.code === 'ELOOP' || error.code === 'ENOTDIR' ? 'unsafe run path'
    : 'run file unreadable';
  process.stderr.write(`run-select: ${reason}\n`);
  process.exitCode = 1;
}
