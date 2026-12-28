import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const checkout = fileURLToPath(new URL('../../../', import.meta.url));
const stop = (message) => ({ state: 'stopped', message });

// The run contract uses a flat front matter, not arbitrary YAML. Reject unsupported syntax
// rather than accepting a partial parse (for example, alongside an alias or a quoted duplicate).
function identity(text, id) {
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(text);
  if (header?.index !== 0) return;
  const fields = new Map();
  for (const line of header[1].split(/\r?\n/)) {
    if (/^[ \t]*(?:#.*)?$/.test(line)) continue;
    const field = /^([a-z][a-z0-9_-]*):[ \t]*([a-z0-9-]+)(?:[ \t]+#.*)?[ \t]*$/.exec(line);
    if (!field || fields.has(field[1])) return;
    fields.set(field[1], field[2]);
  }
  const level = fields.get('level');
  const workflow = fields.get('workflow');
  const mode = fields.get('mode');
  if (fields.get('id') !== id || !['automatic', 'interactive'].includes(mode)) return;
  const status = fields.get('status');
  if (!['active', 'completed', 'closed-unverified', 'abandoned'].includes(status)) return;
  const kind = workflow === 'free' && !fields.has('level') ? 'free'
    : !fields.has('workflow') && ['low', 'medium', 'high'].includes(level) ? 'classic' : undefined;
  if (kind) return { kind, status, updated: fields.get('updated') };
}

function describe(record, parsed) {
  const log = /^## Log[ \t]*\r?$\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(record.text)?.[1];
  return { updated: parsed.updated ?? null, lastLog: log?.trim().split(/\r?\n/).at(-1) || null };
}

const sameFile = (earlier, current) => earlier.state === 'missing' ? current.state === 'missing'
  : current.state === 'read' && earlier.bytes.equals(current.bytes)
    && earlier.version.every((value, index) => value === current.version[index]);

/**
 * Private test entry, never packaged. Its fixture host registers the actual plugin against
 * a preloaded coordinator. The only advancing dependency is the fixture's coordinator
 * submitter; the trusted restore callback owns the write/log convention and writes
 * synchronously after the recheck (exclusive create when no local run existed).
 */
export async function enterFixture({
  directory, packageRoot = checkout, coordinatorSystem, request, mirror,
  chooseSource, confirm, restore, submit, expectedArtifacts = [],
}) {
  const module = (name) => import(pathToFileURL(path.join(packageRoot, 'dist', `${name}.js`)).href);
  const [{ default: plugin, COORDINATOR, startupSettings }, { loadGlobalSettings }, { activeProfile },
    { RUN_ID, RUN_FILE_READ_LIMIT, readRunRecord }, { scopedPath }] = await Promise.all([
    'opencode-plugin', 'config/global-settings', 'settings', 'plugin/run-checkpoint', 'shared/safe-paths',
  ].map(module));
  const { settings, problem } = startupSettings(loadGlobalSettings);
  const workflow = settings && activeProfile(settings).freeMode === true ? 'free' : 'classic';
  if (typeof submit !== 'function') return stop('No está disponible el coordinador del entorno de prueba.');
  if (request?.kind !== 'new' && (request?.kind !== 'resume' ||
      typeof request.id !== 'string' || !RUN_ID.test(request.id))) {
    return stop('Seleccioná explícitamente el ID de la ejecución que querés reanudar.');
  }
  if (typeof coordinatorSystem !== 'string' || !coordinatorSystem.trim()) {
    return stop('No se encontró el coordinador del entorno de prueba.');
  }
  const coordinator = { id: COORDINATOR, system: coordinatorSystem, permissions: [] };
  let registered = false;
  let cleanup;
  try {
    cleanup = await plugin.setup({
      location: { directory, project: { directory } },
      agent: { async transform(apply) {
        await apply({
          list: () => [coordinator],
          update: (id, change) => { if (id === COORDINATOR) { change(coordinator); registered = true; } },
        });
        return { dispose() {} };
      } },
      tool: { hook() {}, transform() {} },
      rpc: { async register() { return { events: { async emit() {} } }; } },
      session: { hook() {} },
      event: { async *subscribe() {} },
    });
  } catch (error) {
    return stop(`No se pudo registrar el coordinador: ${error.message}`);
  }
  const turn = { workflow, agent: COORDINATOR, system: coordinator.system, problem };
  try {
    if (!registered || typeof coordinator.system !== 'string' || !coordinator.system.trim()) {
      return stop('No se pudo registrar el coordinador seleccionado.');
    }
    if (request.kind === 'new') {
      return { state: 'submitted', result: await submit({ ...turn, kind: 'new', prompt: request.prompt }) };
    }
    const { id } = request;
    const local = readRunRecord(directory, id);
    if (local.state === 'unknown') return stop(`No se pudo leer ${id} de forma segura: ${local.reason}.`);
    const label = (kind) => kind === 'free' ? 'Free' : 'clásico';
    function refusal(parsed) {
      if (!parsed) return stop(`No se pudo establecer la identidad de ${id}. Revisá los metadatos de la ejecución.`);
      if (parsed.status !== 'active') return stop(`La ejecución ${id} está cerrada y no se puede reanudar.`);
      if (parsed.kind !== workflow) {
        const setting = parsed.kind === 'free' ? 'Configurá freeMode en true'
          : 'Quitá freeMode o configuralo en false';
        return stop(`La ejecución ${id} pertenece al modo ${label(parsed.kind)}; el perfil activo usa el modo ${label(workflow)}. `
          + `${setting} en el perfil activo de prueba, reiniciá el entorno y reanudá ${id}. No se cambió nada.`);
      }
    }
    const localIdentity = local.state === 'read' ? identity(local.text, id) : undefined;
    if (local.state === 'read') {
      const rejected = refusal(localIdentity);
      if (rejected) return rejected;
    }

    let selected = local;
    if (local.state === 'missing' || request.localIsStale === true) {
      let copy;
      let parsed;
      if (mirror?.directory === directory && mirror.id === id &&
          typeof mirror.observation === 'string' && /^\d+$/.test(mirror.observation) &&
          Buffer.isBuffer(mirror.bytes) && mirror.bytes.length <= RUN_FILE_READ_LIMIT) {
        try {
          const bytes = Buffer.from(mirror.bytes);
          copy = { bytes, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), observation: mirror.observation };
          parsed = identity(copy.text, id);
        } catch { /* undecodable mirror data */ }
      }
      if (!parsed) return stop(`No hay una copia válida de ${id} para este proyecto.`);
      if (local.state === 'missing') selected = copy;
      else {
        const choice = await chooseSource?.({ id, local: describe(local, localIdentity), mirror: describe(copy, parsed) });
        if (choice === 'mirror') selected = copy;
        else if (choice !== 'local') return stop(`No se confirmó qué copia de ${id} usar.`);
      }
      // Choosing a mismatched mirror must not reach restore confirmation.
      if (selected === copy) {
        const rejected = refusal(parsed);
        if (rejected) return rejected;
      }
    }
    const restoring = selected !== local;
    const runPath = path.join(directory, '.mdd', 'runs', `${id}.md`);
    const missingArtifacts = restoring ? expectedArtifacts.filter((name) => {
      const target = scopedPath(directory, path.join('.mdd', 'runs', id, name));
      if (path.dirname(target) !== path.join(directory, '.mdd', 'runs', id)) throw new Error('Invalid fixture artifact name');
      return !fs.existsSync(target);
    }) : [];
    if (restoring && typeof restore !== 'function') return stop(`No se puede restaurar ${id} en este entorno de prueba.`);
    if (await confirm?.({ id, runPath, restoring, missingArtifacts }) !== true) {
      return stop(`No se confirmó la reanudación de ${id}.`);
    }
    if (!sameFile(local, readRunRecord(directory, id))) {
      return stop(`El archivo de ${id} cambió antes de continuar. Volvé a leerlo y confirmá de nuevo.`);
    }
    if (restoring) {
      restore({ id, runPath, observation: selected.observation, bytes: selected.bytes, missingArtifacts, replace: local.state === 'read' });
      const restored = readRunRecord(directory, id);
      if (restored.state !== 'read' || refusal(identity(restored.text, id))) {
        return stop(`No se pudo validar el archivo restaurado de ${id}.`);
      }
    }
    return { state: 'submitted', result: await submit({ ...turn, kind: 'resume', id, runPath }) };
  } finally {
    await cleanup?.();
  }
}
