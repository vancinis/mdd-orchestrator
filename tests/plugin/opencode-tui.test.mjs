import assert from 'node:assert/strict';
import test from 'node:test';
import plugin from '../../dist/opencode-tui.js';

const location = { directory: '/fixture' };
const home = { type: 'home' };
const root = { type: 'session', sessionID: 'root' };
const model = { providerID: 'p', id: 'm' };

function setup() {
  let command, listener;
  const f = {
    route: home, location, selection: undefined, stored: model, composer: { providerID: 'p', modelID: 'm' },
    state: { global: 'default', names: ['default', 'sol'] },
    calls: [], toasts: [], navigations: [], syncs: [],
  };
  const stop = plugin.setup({
    get location() { return f.location; },
    keymap: { layer: factory => { const layer = factory(); assert.equal(layer.mode, 'global'); [command] = layer.commands; } },
    data: {
      location: { default: () => location },
      session: { sync: async id => { f.syncs.push(id); await f.syncPending; } },
    },
    client: {
      session: { get: async () => ({ model: f.stored, agent: 'mdd-orchestrator' }) },
      rpc: () => ({
        list: async (input, options) => { f.calls.push(['list', input, options]); return f.state; },
        choose: async (input, options) => {
          f.calls.push(['choose', input, options]);
          await f.choosePending;
          return { sessionID: input.sessionID ?? 'created', selected: input.profile ?? undefined };
        },
        events: { on: (_, callback) => { listener = callback; return () => { listener = undefined; }; } },
      }),
    },
    ui: {
      router: { current: () => f.route, navigate: route => f.navigations.push(route) },
      dialog: { select: async options => { f.dialog = options; return f.selection; } },
      toast: { show: toast => f.toasts.push(toast) },
      model: { current: () => f.composer },
    },
  });
  return Object.assign(f, { command, stop, emit: event => listener?.(event) });
}

test('slash and palette share a command; cancel and home global leave sessions untouched', async () => {
  const f = setup();
  assert.equal(f.command.palette, true);
  assert.equal(f.command.slash.name, 'mdd-profile');
  await f.command.run();
  assert.equal(f.dialog.options.length, 3);
  assert.notEqual(f.dialog.options[0].value, f.dialog.options[1].value);
  f.selection = f.dialog.options[0].value;
  await f.command.run();
  assert.deepEqual(f.calls, [['list', {}, { location }], ['list', {}, { location }]]);
  assert.deepEqual(f.navigations, []);
});

test('a named global selection is a pin; home waits for save and sync before navigating', async () => {
  const f = setup();
  await f.command.run();
  f.selection = f.dialog.options.find(option => option.title === 'default').value;
  const save = Promise.withResolvers();
  const sync = Promise.withResolvers();
  f.choosePending = save.promise;
  f.syncPending = sync.promise;
  const running = f.command.run();
  await new Promise(setImmediate);
  assert.deepEqual(f.calls.at(-1), ['choose', { profile: 'default' }, { location }]);
  assert.deepEqual(f.syncs, []);
  save.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(f.syncs, ['created']);
  assert.deepEqual(f.navigations, []);
  sync.resolve();
  await running;
  assert.deepEqual(f.navigations, [{ type: 'session', sessionID: 'created' }]);
});

test('existing selection respects current pin, rejects stale drafts and routes, and resets explicitly', async () => {
  const f = setup();
  f.route = root;
  f.state.selected = 'sol';
  await f.command.run();
  assert.equal(f.dialog.current, f.dialog.options.find(option => option.title === 'sol').value);
  f.selection = f.dialog.options[0].value;
  f.composer.variant = 'high';
  await f.command.run();
  assert.match(f.toasts.at(-1).message, /borrador/i);
  assert.equal(f.calls.some(([method]) => method === 'choose'), false);
  f.composer.variant = 'default';
  const choose = Promise.withResolvers();
  f.selection = choose.promise;
  const running = f.command.run();
  await new Promise(setImmediate);
  f.route = home;
  choose.resolve(f.dialog.options[0].value);
  await running;
  assert.equal(f.calls.some(([method]) => method === 'choose'), false);
  f.route = root;
  f.selection = f.dialog.options[0].value;
  await f.command.run();
  assert.deepEqual(f.calls.at(-1), ['choose', { sessionID: 'root', profile: null }, { location }]);
  assert.deepEqual(f.navigations, []);
});

test('warning delivery is location and session scoped and cleanup unsubscribes', () => {
  const f = setup();
  f.route = root;
  const data = { sessionID: 'root', reason: 'profile-deleted' };
  f.emit({ location: { directory: '/other' }, data });
  f.emit({ location, data: { ...data, sessionID: 'other' } });
  assert.deepEqual(f.toasts, []);
  f.emit({ location, data });
  assert.match(f.toasts[0].message, /ya no existe/);
  f.stop();
  f.emit({ location, data });
  assert.equal(f.toasts.length, 1);
});

test('save failures identify the created session without navigating or retrying', async () => {
  const f = setup();
  await f.command.run();
  f.selection = f.dialog.options.at(-1).value;
  const pending = Promise.withResolvers();
  f.choosePending = pending.promise;
  const running = f.command.run();
  await new Promise(setImmediate);
  pending.reject({ type: 'selection', data: { reason: 'save', sessionID: 'created' } });
  await running;
  assert.match(f.toasts.at(-1).message, /created/);
  assert.deepEqual(f.syncs, []);
  assert.deepEqual(f.navigations, []);
  assert.equal(f.calls.filter(([method]) => method === 'choose').length, 1);
});

test('a tab switched during save is not replaced by the newly created session', async () => {
  const f = setup();
  await f.command.run();
  f.selection = f.dialog.options.at(-1).value;
  const pending = Promise.withResolvers();
  f.choosePending = pending.promise;
  const running = f.command.run();
  await new Promise(setImmediate);
  f.route = root;
  pending.resolve();
  await running;
  assert.deepEqual(f.navigations, []);
});
