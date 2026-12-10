import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';

const limit = 16 * 1024;
const prefix = 'MDD-RUN-MIRROR';
const trailer = Buffer.from(`\n${prefix} END`);
const schemaDigest = 'c9c5589be7a573393856b013dd932af7cbb17bef0403e77476310aa0558a67fe';
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

class MirrorError extends Error {}
const reject = message => { throw new MirrorError(message); };
const absent = path => {
  try {
    fs.lstatSync(path);
    return false;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
};

function parse([verb, id, dirFlag, dir, projectFlag, project, ...flags]) {
  if (!['save', 'inspect', 'recover'].includes(verb) ||
      !/^\d{8}-[a-z0-9][a-z0-9-]{0,102}(?![\s\S])/.test(id ?? '') ||
      dirFlag !== '--data-dir' || !dir || !isAbsolute(dir) || dir !== resolve(dir) || dir !== dir.trim() ||
      projectFlag !== '--project' || !/^[a-z0-9][a-z0-9._-]{0,119}(?![\s\S])/.test(project ?? ''))
    reject('invalid arguments; use save|inspect|recover <id> --data-dir <absolute> --project <canonical>');
  const compare = verb === 'inspect' && flags.length === 1 && flags[0] === '--compare';
  const confirmed = verb === 'recover' && flags.length === 3 && flags[0] === '--confirm' &&
    /^[1-9]\d{0,15}(?![\s\S])/.test(flags[1]) && Number.isSafeInteger(Number(flags[1])) &&
    /^[a-f0-9]{64}(?![\s\S])/.test(flags[2]);
  if (!(compare || confirmed || (verb !== 'recover' && flags.length === 0)))
    reject('invalid options; inspect accepts --compare, recover requires --confirm <observation-id> <sha256>');
  return { verb, id, dir, project, compare, confirmationId: Number(flags[1]), confirmationSha: flags[2],
    title: `MDD run ${id}`, topic: `mdd/run/${id}` };
}

function runPath(root, id) {
  root = fs.realpathSync(root);
  const runs = join(root, '.mdd', 'runs');
  for (const dir of [join(root, '.mdd'), runs]) {
    if (absent(dir) || !fs.lstatSync(dir).isDirectory()) reject('missing or unsafe run directory');
  }
  return join(runs, `${id}.md`);
}

function readLocal(path) {
  const stat = () => fs.lstatSync(path, { bigint: true });
  const before = stat();
  if (!before.isFile() || before.nlink !== 1n) reject('unsafe run file');
  const same = (a, b) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'nlink'].every(key => a[key] === b[key]);
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    if (!same(before, fs.fstatSync(fd, { bigint: true }))) reject('run file changed during read');
    if (before.size > limit) reject('unsupported run size');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) reject('run file changed during read');
      offset += count;
    }
    if (!same(before, fs.fstatSync(fd, { bigint: true })) || !same(before, stat()))
      reject('run file changed during read');
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function validate(bytes, id) {
  if (bytes.length > limit) reject('unsupported run size');
  let text;
  try { text = decoder.decode(bytes); } catch { reject('invalid UTF-8'); }
  if (text.includes('\0')) reject('NUL is not supported');
  if (/<\s*\/?\s*private\b/i.test(text)) reject('private markers are not supported');
  const lines = text.split(/\r?\n/);
  const malformed = () => reject('invalid 0.2 front matter');
  if (!/^\uFEFF?---[ \t]*$/.test(lines[0])) malformed();
  const fields = new Map();
  let closed = false;
  for (const line of lines.slice(1)) {
    if (/^---[ \t]*$/.test(line)) { closed = true; break; }
    if (/^[ \t]*(?:#.*)?$/.test(line)) continue;
    const field = /^([a-zA-Z][\w-]*):(?:[ \t]+(.*))?$/.exec(line);
    if (!field || fields.has(field[1])) malformed();
    fields.set(field[1], (field[2] ?? '').split(/(?:^|[ \t])#/, 1)[0].trim());
  }
  const runStatus = fields.get('status');
  if (!closed || fields.get('id') !== id ||
      !['active', 'completed', 'closed-unverified', 'abandoned'].includes(runStatus) ||
      !['low', 'medium', 'high'].includes(fields.get('level')) ||
      !['automatic', 'interactive'].includes(fields.get('mode'))) malformed();
  for (const name of ['created', 'updated']) {
    if (fields.has(name) && !/^\d{4}-\d{2}-\d{2}$/.test(fields.get(name))) malformed();
  }
  return { runStatus, updated: fields.get('updated') ?? null };
}

function frame(bytes) {
  return Buffer.concat([Buffer.from(`${prefix} v1 ${bytes.length} ${digest(bytes)}\n`), bytes, trailer]);
}

const storedLimit = limit + frame(Buffer.alloc(0)).length + 4;

function decode(content, id) {
  if (content.length > storedLimit) reject('unsupported stored size');
  let bytes = content;
  let format = 'plain';
  const start = content.subarray(0, 96).toString('utf8');
  if (start.startsWith(prefix)) {
    const header = /^MDD-RUN-MIRROR v1 ([1-9]\d{0,4}) ([a-f0-9]{64})\n/.exec(start);
    if (!header) reject('unsupported or invalid frame');
    const length = Number(header[1]);
    const end = header[0].length + length;
    bytes = content.subarray(header[0].length, end);
    if (length > limit || bytes.length !== length ||
        !content.subarray(end).equals(trailer) || digest(bytes) !== header[2])
      reject('invalid frame length or digest');
    format = 'v1';
  }
  return { bytes, format, ...validate(bytes, id) };
}

function destination(dir) {
  if (process.platform === 'win32') reject('the local mirror requires a POSIX host');
  const owned = (stat, privateMode = true) =>
    stat.uid === process.getuid() && !(stat.mode & (privateMode ? 0o077 : 0o022));
  if (absent(dir)) reject('missing Engram store');
  const info = fs.lstatSync(dir);
  if (!info.isDirectory() || !owned(info)) reject('Engram data directory must be private and owned');
  const cwd = fs.realpathSync(dir);
  const db = join(cwd, 'engram.db');
  const identity = join(cwd, '.instance-id');
  if (absent(db) || absent(identity)) reject('missing initialized Engram store');
  // The CLI uses these files as part of opening the store. Do not follow links.
  for (const name of ['engram.db', 'engram.db-wal', 'engram.db-shm', 'engram.db-journal',
    '.instance-id', '.instance-id.lock', '.migrate.lock']) {
    const path = join(cwd, name);
    if (absent(path)) continue;
    const stat = fs.lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || !owned(stat, !name.endsWith('.lock')))
      reject('unsafe Engram store file');
  }
  // Do not ask the CLI to initialize or repair a malformed instance identity.
  const fd = fs.openSync(identity, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const bytes = Buffer.alloc(34);
    const length = fs.readSync(fd, bytes, 0, bytes.length, null);
    if (!/^[0-9a-f]{32}\n?(?![\s\S])/.test(bytes.subarray(0, length).toString('latin1')))
      reject('invalid Engram instance identity');
  } finally {
    fs.closeSync(fd);
  }
  const { dev, ino } = fs.lstatSync(db, { bigint: true });
  return { cwd, db, dev, ino };
}

function readObservation({ db, dev, ino }, { title, project, topic }) {
  const stat = fs.lstatSync(db, { bigint: true });
  if (stat.dev !== dev || stat.ino !== ino) reject('Engram store changed');
  const conn = new DatabaseSync(db, { readOnly: true });
  try {
    conn.exec('PRAGMA busy_timeout = 1000; PRAGMA trusted_schema = OFF; BEGIN');
    // Pin the schema emitted by a fresh 3.7.2 store, not merely the columns in the SELECT.
    // Cap schema material hashed and never serialize any observation, session or prompt here.
    const schema = conn.prepare(`SELECT substr(type,1,32) AS type, substr(name,1,128) AS name,
      substr(tbl_name,1,128) AS tbl_name, substr(sql,1,4096) AS sql
      FROM sqlite_schema ORDER BY sqlite_schema.type, sqlite_schema.name LIMIT 128`).all();
    if (conn.prepare('PRAGMA user_version').get().user_version !== 1 ||
        conn.prepare('PRAGMA application_id').get().application_id !== 0 ||
        conn.prepare('PRAGMA encoding').get().encoding !== 'UTF-8' ||
        digest(JSON.stringify(schema)) !== schemaDigest) reject('unsupported Engram schema');
    if (conn.prepare("SELECT 1 FROM project_aliases WHERE kind = 'key' AND alias_key = ? LIMIT 1").get(project))
      reject('project must not be an alias');
    if (conn.prepare('SELECT 1 FROM sync_enrolled_projects WHERE lower(project) = ? LIMIT 1').get(project))
      reject('project is enrolled in cloud sync');

    // A different explicitly owned project is allowed to use the same topic. An unowned
    // row or a case variant is not a safe fallback. Include every scope and org at this topic.
    const rows = conn.prepare(`SELECT id AS observationId,
      (title = ? AND project = ? AND type = 'decision' AND scope = 'project' AND
        topic_key = ? AND coalesce(org, '') = '' AND superseded_by_sync_id IS NULL AND
        expires_at IS NULL AND typeof(content) = 'text') AS canonical,
      length(CAST(content AS BLOB)) AS size
      FROM observations WHERE topic_key = ? AND deleted_at IS NULL AND
        (lower(project) = ? OR project IS NULL OR project = '') LIMIT 2`)
      .all(title, project, topic, topic, project);
    if (rows.length > 1) reject('ambiguous live observation');
    if (!rows.length) {
      // CLI save can deduplicate by title/content against a different topic if no topic exists.
      if (conn.prepare(`SELECT 1 FROM observations WHERE title = ? AND project = ?
        AND scope = 'project' AND type = 'decision' AND deleted_at IS NULL LIMIT 1`).get(title, project))
        reject('canonical title already belongs to a different topic');
      return undefined;
    }
    const [{ observationId, canonical, size }] = rows;
    if (!canonical || !Number.isSafeInteger(observationId) || observationId <= 0)
      reject('canonical observation metadata mismatch');
    if (!Number.isSafeInteger(size) || size > storedLimit) reject('unsupported stored size');
    const { content } = conn.prepare('SELECT CAST(content AS BLOB) AS content FROM observations WHERE id = ?')
      .get(observationId);
    return { observationId, content: Buffer.from(content) };
  } catch (error) {
    if (error instanceof MirrorError) throw error;
    reject('Engram store could not be read');
  } finally {
    conn.close();
  }
}

function trustedCli() {
  // PATH is operator-controlled; relative and empty entries are never trusted.
  for (const entry of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    const candidate = join(entry, 'engram');
    try {
      const binary = fs.realpathSync(candidate);
      if (!fs.statSync(binary).isFile()) continue;
      fs.accessSync(binary, fs.constants.X_OK);
      return binary;
    } catch { /* try the next absolute PATH entry */ }
  }
  reject('trusted Engram executable unavailable');
}

function command(binary, home, destinationDir, args) {
  return spawnSync(binary, args, {
    cwd: home, env: { HOME: home, TMPDIR: home, ENGRAM_DATA_DIR: destinationDir },
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 5000,
    killSignal: 'SIGKILL', maxBuffer: 4096,
  });
}

function recover(path, bytes) {
  const temp = fs.mkdtempSync(join(dirname(path), '.mirror-'));
  const staged = join(temp, 'run');
  try {
    fs.writeFileSync(staged, bytes, { flag: 'wx', mode: 0o600 });
    // Atomic publication without replacing a local file that appeared after inspect.
    try { fs.linkSync(staged, path); } catch (error) {
      if (error.code === 'EEXIST') reject('local file exists; not replaced');
      throw error;
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function receipt(status, { id, project }, observationId, { bytes, format, runStatus, updated }) {
  return { status, id, project, observationId, format, bytes: bytes.length,
    sha256: digest(bytes), runStatus, updated };
}

export function mirror(args, { root = process.cwd(), invoke, readObservation: read = readObservation } = {}) {
  let operation;
  let uncertain = false;
  let home;
  try {
    operation = parse(args);
    const { verb, id, project, title, topic, compare, confirmationId, confirmationSha } = operation;
    const path = runPath(root, id);
    const exists = !absent(path);
    if (exists && verb === 'recover') reject('local file exists; not replaced');
    if (exists && verb === 'inspect' && !compare) return { status: 'local-exists', id, project };
    if ((verb === 'save' || compare) && !exists) reject('local run file missing');
    const bytes = (verb === 'save' || compare) && readLocal(path);
    const metadata = bytes && validate(bytes, id);
    const dest = destination(operation.dir);
    if (!invoke) {
      const executable = trustedCli();
      home = fs.mkdtempSync(join(tmpdir(), 'mdd-mirror-'));
      invoke = (directory, argv) => command(executable, home, directory, argv);
    }
    const version = invoke(dest.cwd, ['--version']);
    if (version.error || version.status !== 0 || !/^engram 3\.7\.2\r?\n?(?![\s\S])/.test(version.stdout))
      reject('requires Engram 3.7.2');
    const current = read(dest, operation);
    const snapshot = current && decode(current.content, id);
    if (verb === 'inspect') {
      if (!snapshot) reject('no canonical observation');
      const result = receipt('inspected', operation, current.observationId, snapshot);
      if (compare) result.local = { bytes: bytes.length, sha256: digest(bytes), ...metadata };
      return result;
    }
    if (verb === 'recover') {
      if (!snapshot || current.observationId !== confirmationId || digest(snapshot.bytes) !== confirmationSha)
        reject('confirmation does not match the current observation');
      recover(path, snapshot.bytes);
      return receipt('recovered', operation, current.observationId, snapshot);
    }
    if (snapshot?.format === 'v1' && snapshot.bytes.equals(bytes))
      return receipt('unchanged', operation, current.observationId, snapshot);
    const framed = frame(bytes);
    uncertain = true;
    const saved = invoke(dest.cwd, ['save', '--project', project, '--type', 'decision', '--scope',
      'project', '--topic', topic, '--', title, framed.toString('utf8')]);
    if (saved.error?.code === 'ETIMEDOUT') reject('Engram save timed out');
    if (saved.error || saved.status !== 0) reject('Engram save failed');
    const verified = read(dest, operation);
    if (!verified || (current && verified.observationId !== current.observationId) ||
        !verified.content.equals(framed)) reject('Engram readback mismatch');
    return receipt('saved', operation, verified.observationId, { bytes, format: 'v1', ...metadata });
  } catch (error) {
    const action = { save: 'saved', inspect: 'inspected', recover: 'recovered' }[operation?.verb] ?? 'run';
    const state = uncertain ? 'not verified; store may have changed' : `not ${action}`;
    throw new MirrorError(`${state}: ${error instanceof MirrorError ? error.message : 'local operation failed'}`);
  } finally {
    if (home) fs.rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(mirror(process.argv.slice(2)))}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof MirrorError ? error.message : 'local mirror failed'}\n`);
    process.exitCode = 1;
  }
}
