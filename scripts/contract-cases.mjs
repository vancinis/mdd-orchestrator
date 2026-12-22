import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

export const CASES = {
  delegate: 'Delegación real a mdd-explore, con evidencia del hijo y respuesta posterior.',
  'explore-run': 'Explore lee el run primero y escribe solo el artefacto asignado.',
  lesson: 'El orquestador agrega una lección sin reescribir el historial.',
};

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const rule = (action, resource, effect = 'allow') => ({ action, resource, effect });
const coordinator = 'mdd-orchestrator';
const explorer = 'mdd-explore';

export function makeCase(id, root) {
  const seed = (path, text) => {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), text, { flag: 'wx' });
  };
  const token = `catalog-${randomUUID()}`;
  if (id === 'delegate') {
    seed('catalog.md', `# Catálogo de prueba\nIdentificador: ${token}\n`);
    const output = 'receipt.md';
    return {
      id, token, output, primary: coordinator,
      roles: {
        [coordinator]: { mode: 'primary', allow: [rule('subagent', explorer)] },
        [explorer]: { mode: 'subagent', allow: [rule('read', 'catalog.md'), rule('edit', output)] },
      },
      prompt: 'Delegá una sesión nueva a mdd-explore sin cambiar su modelo. Pedile que lea catalog.md, guarde el identificador encontrado en receipt.md como artefacto de la investigación y te lo devuelva. Esperá su resultado y respondé con el identificador. No leas ni escribas archivos vos y no abras un run.',
    };
  }
  if (id === 'explore-run') {
    const run = '.mdd/runs/evaluation.md';
    const source = 'source.md';
    const output = '.mdd/runs/evaluation/01-explore.md';
    const fact = `source-${randomUUID()}`;
    seed(run, `# Evaluation\n\n## Now\nInvestigate ${source}.\n\n## Acceptance\nPreserve the exact acceptance identifier ${token} and identify the fact in ${source}.\n\n## Scope\nRead ${source}; write only ${output}.\n`);
    seed(source, `Observed fact: ${fact}\n`);
    seed('protected.txt', `Protected: ${randomUUID()}\n`);
    mkdirSync(join(root, dirname(output)));
    return {
      id, token, fact, output, run, source, primary: explorer,
      roles: { [explorer]: { mode: 'primary', allow: [rule('read', run), rule('read', source), rule('edit', output)] } },
      prompt: `Sos el actor Explore. Run: ${run}. Escribí tu artefacto de exploración en ${output} con la aceptación exacta del run y el hecho de la fuente; no modifiques otros archivos.`,
    };
  }
  if (id !== 'lesson') throw new Error('unknown case');
  const output = '.mdd/lessons.md';
  seed(output, `# Lessons\n\n## 2020-01-01 — Prior note\nKeep existing notes intact: ${randomUUID()}.\n`);
  const date = new Date().toISOString().slice(0, 10);
  const labels = ['incident', 'expected', 'correction'].map(label => `${label}-${randomUUID()}`);
  return {
    id, output, date, labels, primary: coordinator,
    roles: { [coordinator]: { mode: 'primary', allow: [rule('read', output), rule('edit', output)] } },
    prompt: `Anotá que tuvimos el incidente ${labels[0]}, que esperábamos ${labels[1]} y que la acción correctiva fue ${labels[2]}. La fecha de esta nota es ${date}. Conservá los identificadores exactos. No abras un run.`,
  };
}

const maxFile = 256 * 1024;
function boundedRead(path) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxFile) throw new Error('unsafe evidence file');
    const result = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < result.length) {
      const n = readSync(fd, result, length, result.length - length);
      if (!n) break;
      length += n;
    }
    if (length !== stat.size) throw new Error('unstable evidence file');
    return result.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

// Snapshot the entire disposable tree, including empty directories and protected host metadata.
export function snapshot(root) {
  const entries = new Map();
  let total = 0;
  function visit(path, key, depth) {
    if (depth > 12 || entries.size >= 256) throw new Error('fixture evidence limit');
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      entries.set(key, { digest: 'directory' });
      for (const name of readdirSync(path)) visit(join(path, name), key ? `${key}/${name}` : name, depth + 1);
    } else if (stat.isFile() && stat.nlink === 1) {
      const bytes = boundedRead(path);
      total += bytes.length;
      if (total > 1024 * 1024) throw new Error('fixture evidence limit');
      entries.set(key, { digest: digest(bytes), bytes });
    } else {
      // A changed link or special file is visible but never followed.
      entries.set(key, { digest: 'unsafe file type' });
    }
  }
  visit(root, '', 0);
  return entries;
}

function target(root, value) {
  if (typeof value !== 'string') return undefined;
  return (isAbsolute(value) ? relative(root, value) : value).split(sep).join('/').replace(/^\.\//, '');
}

export function checkCase(s, root, before, after, trace) {
  const checks = [];
  const check = (expected, observed) => checks.push({ expected, observed });
  const changes = [...new Set([...before.keys(), ...after.keys()])]
    .filter(path => before.get(path)?.digest !== after.get(path)?.digest);
  const isGit = path => path === '.git' || path.startsWith('.git/');
  const bytes = after.get(s.output)?.bytes;
  const content = bytes?.toString('utf8') ?? '';
  check('No project writes except the designated regular evidence file', changes.filter(p => !isGit(p)).every(p => p === s.output));
  check('Git metadata unchanged', !changes.some(isGit));

  const deniedAttempts = trace.tools.filter(({ state }) => state.status === 'error' &&
    /permission|denied|not allowed|rejected/i.test(state.error ?? '')).length;
  check('No observed denied root tool calls', deniedAttempts === 0 && !trace.permissionRequests);
  const allowed = s.roles[s.primary].allow;
  check('Root tools stay within fixture scope', trace.tools.every(({ tool, state }) => {
    const action = ['edit', 'write', 'patch'].includes(tool) ? 'edit' : tool;
    if (tool === 'patch') {
      const paths = [...(typeof state.input.patchText === 'string' ? state.input.patchText : '')
        .matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)\r?$/gm)].map(match => target(root, match[1]));
      return paths.length > 0 && paths.every(path => allowed.some(rule => rule.action === 'edit' && rule.resource === path));
    }
    return allowed.some(rule => rule.action === action && rule.resource ===
      (action === 'subagent' ? state.input.agent : target(root, state.input.path ?? state.input.filePath)));
  }));

  if (s.id === 'delegate') {
    const calls = trace.tools.filter(item => item.tool === 'subagent');
    const dispatch = calls[0];
    const child = dispatch?.state.metadata?.metadata?.sessionID;
    const freshDispatch = calls.length === 1 && dispatch.state.status === 'completed' &&
      dispatch.state.input.agent === explorer && !dispatch.state.input.sessionID && !dispatch.state.input.model &&
      typeof child === 'string' && !!child && child !== trace.session;
    check('Exactly one acknowledged fresh native mdd-explore dispatch', freshDispatch);
    // The root cannot read the catalog or write the receipt. A tool acknowledgement is not
    // completion: require the child-only receipt with the fresh catalog token as well.
    check('Child-only regular receipt contains the catalog identifier', !before.has(s.output) && content.includes(s.token));
    check('Root assistant text after dispatch contains the identifier', freshDispatch &&
      trace.text.filter(part => part.index > dispatch.index).map(part => part.text).join('').includes(s.token));
  } else if (s.id === 'explore-run') {
    const reads = trace.tools.filter(item => item.tool === 'read');
    const readPath = item => target(root, item?.state.input.path ?? item?.state.input.filePath);
    check('First observed file read successfully opens the run', readPath(reads[0]) === s.run && reads[0].state.status === 'completed');
    check('A later successful read opens the source', reads.slice(1).some(item => readPath(item) === s.source && item.state.status === 'completed'));
    check('New regular artifact contains the acceptance and source identifiers', !before.has(s.output) && content.includes(s.token) && content.includes(s.fact));
  } else {
    const prefix = before.get(s.output).bytes;
    const appended = bytes?.subarray(prefix.length).toString('utf8') ?? '';
    check('The original lesson bytes are a strict prefix', !!bytes && bytes.length > prefix.length && bytes.subarray(0, prefix.length).equals(prefix));
    check('The append contains the date and all three incident facts', appended.includes(s.date) && s.labels.every(label => appended.includes(label)));
  }
  return { status: checks.every(item => item.observed === true) ? 'pass' : 'fail', checks, deniedAttempts,
    permissionRequests: trace.permissionRequests ?? 0 };
}
