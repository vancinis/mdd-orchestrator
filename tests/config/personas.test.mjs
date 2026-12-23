import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { listPersonas, loadPersonaSelections, readPersona, savePersonaSelections } from '../../dist/config/personas.js';

function fixture(t) {
  const directory = fs.mkdtempSync(join(tmpdir(), 'mdd-personas-'));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(directory, 'config');
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const owned = join(directory, 'config', 'opencode', 'mdd');
  const personas = join(owned, 'personas');
  const store = join(owned, 'persona-selections.json');
  return { directory, owned, personas, store };
}

test('missing global paths are read-only, and workspace lookalikes are ignored', t => {
  const { directory, owned, personas } = fixture(t);
  const project = join(directory, 'project');
  fs.mkdirSync(join(project, 'mdd', 'personas'), { recursive: true });
  fs.writeFileSync(join(project, 'mdd', 'personas', 'local.md'), 'Project-only guidance');
  const cwd = process.cwd();
  try {
    process.chdir(project);
    assert.deepEqual(listPersonas(), { names: [] });
    assert.deepEqual(loadPersonaSelections(), { selections: {} });
    assert.match(readPersona('local.md').problem, /persona/i);
    assert.deepEqual(fs.readdirSync(directory), ['project']);
    fs.mkdirSync(owned, { recursive: true });
    assert.deepEqual(listPersonas(), { names: [] });
    assert.deepEqual(fs.readdirSync(owned), []);
    fs.mkdirSync(personas);
    assert.deepEqual(listPersonas(), { names: [] });
  } finally { process.chdir(cwd); }
});

test('discovery and direct reads agree on valid, exact names and bounded literal UTF-8 bodies', t => {
  const { personas } = fixture(t);
  fs.mkdirSync(personas, { recursive: true });
  const literal = '---\nmodel: ignored\n---\n@reference.md\n';
  const boundary = 'é'.repeat(8192);
  for (const [name, body] of Object.entries({
    'Guía de diseño.MD': `\ufeff${literal}`, 'boundary.md': boundary,
    'large.md': `${boundary}a`, 'blank.md': '\ufeff \r\n\t',
    'nul.md': 'before\0after', 'other.txt': 'ordinary text',
    'bad.md': Buffer.from([0xc3, 0x28]),
  })) fs.writeFileSync(join(personas, name), body);
  fs.mkdirSync(join(personas, 'sub.md'));
  fs.writeFileSync(join(personas, 'sub.md', 'nested.md'), 'nested');
  assert.deepEqual(listPersonas().names, ['Guía de diseño.MD', 'boundary.md']);
  assert.deepEqual(readPersona('Guía de diseño.MD'), { body: literal });
  assert.deepEqual(readPersona('boundary.md'), { body: boundary });
  for (const name of ['guía de diseño.MD', 'missing.md', 'large.md', 'blank.md', 'nul.md', 'other.txt',
    'bad.md', 'sub.md', 'sub.md/nested.md', 'sub.md\\nested.md', '../boundary.md', '..\\boundary.md',
    join(personas, 'boundary.md'), 'C:boundary.md', 'AUX.md', 'x\u007f.md', 'x\n.md']) {
    const result = readPersona(name);
    assert.equal(result.body, undefined, name);
    assert.match(result.problem, /persona/i, name);
  }
  fs.rmSync(join(personas, 'boundary.md'));
  assert.match(readPersona('boundary.md').problem, /persona/i);
});

test('links and nonregular paths cannot supply personas or selection storage', t => {
  const { directory, owned, personas, store } = fixture(t);
  fs.mkdirSync(personas, { recursive: true });
  const target = join(directory, 'outside.md');
  fs.writeFileSync(target, 'outside');
  fs.linkSync(target, join(personas, 'hard.md'));
  fs.linkSync(target, store);
  assert.deepEqual(listPersonas().names, []);
  assert.match(readPersona('hard.md').problem, /persona/i);
  assert.match(loadPersonaSelections().problem, /persona-selections\.json/);
  assert.throws(() => savePersonaSelections({ main: 'good.md' }), /persona-selections\.json/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'outside');
  const outside = join(directory, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(join(outside, 'good.md'), 'outside');
  fs.symlinkSync(outside, join(personas, 'linked.md'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.match(readPersona('linked.md').problem, /persona/i);
  assert.deepEqual(listPersonas().names, []);
  fs.rmSync(personas, { recursive: true });
  fs.symlinkSync(outside, personas, process.platform === 'win32' ? 'junction' : 'dir');
  assert.match(listPersonas().problem, /personas/i);
  assert.match(readPersona('good.md').problem, /persona/i);
  fs.rmSync(owned, { recursive: true });
  fs.symlinkSync(outside, owned, process.platform === 'win32' ? 'junction' : 'dir');
  assert.match(listPersonas().problem, /personas/i);
  assert.match(loadPersonaSelections().problem, /persona-selections\.json/);
});

test('sparse profile selections round trip, retain stale names, and survive a failed write', t => {
  const { owned, store } = fixture(t);
  fs.mkdirSync(owned, { recursive: true });
  savePersonaSelections({});
  assert.equal(fs.existsSync(store), false);
  const selected = { main: 'No longer there.md', work: 'Guía.MD' };
  savePersonaSelections(selected);
  assert.deepEqual(loadPersonaSelections(), { selections: selected });
  const previous = fs.readFileSync(store);
  const lock = `${store}.lock`;
  fs.writeFileSync(lock, 'another writer');
  assert.throws(() => savePersonaSelections({ work: 'Guía.MD' }), /persona-selections\.json/);
  assert.deepEqual(fs.readFileSync(store), previous);
  fs.unlinkSync(lock);
  savePersonaSelections({ work: 'Guía.MD' });
  assert.deepEqual(loadPersonaSelections(), { selections: { work: 'Guía.MD' } });
  savePersonaSelections({});
  assert.deepEqual(loadPersonaSelections(), { selections: {} });
  assert.deepEqual(fs.readdirSync(owned), []);
});

test('malformed, unsafe, oversized and non-file stores are reported and never replaced', t => {
  const { owned, store } = fixture(t);
  fs.mkdirSync(owned, { recursive: true });
  for (const content of ['{', 'null', '[]', '{"constructor":"good.md"}', '{"bad/key":"good.md"}',
    '{"main":null}', '{"main":"..\\\\bad.md"}', '{"main":"AUX.md"}', ' '.repeat(128 * 1024 + 1),
    Buffer.concat([Buffer.from('{"main":"'), Buffer.from([0xff]), Buffer.from('.md"}')])]) {
    fs.writeFileSync(store, content);
    const previous = fs.readFileSync(store);
    const result = loadPersonaSelections();
    assert.deepEqual(result.selections, {});
    assert.match(result.problem, /persona-selections\.json/);
    assert.throws(() => savePersonaSelections({ main: 'good.md' }), /persona-selections\.json/);
    assert.deepEqual(fs.readFileSync(store), previous);
  }
  fs.unlinkSync(store);
  fs.mkdirSync(store);
  assert.match(loadPersonaSelections().problem, /persona-selections\.json/);
  assert.throws(() => savePersonaSelections({ main: 'good.md' }), /persona-selections\.json/);
  assert.deepEqual(fs.readdirSync(store), []);
});
