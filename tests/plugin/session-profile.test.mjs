import assert from 'node:assert/strict';
import test from 'node:test';
import { registerSessionProfiles } from '../../dist/session-profile.js';
import { parseSettings } from '../../dist/settings.js';

const coordinator = 'mdd-orchestrator';
const a = { providerID: 'a', id: 'nested/model' };
const b = { providerID: 'b', id: 'nested/model', variant: 'high' };
const deep = { ...a, variant: 'deep' };
const manual = { ...a, variant: 'low' };
const directory = '/fixture';
const location = { directory };
const initial = () => ({
  version: 1, activeProfile: 'default',
  profiles: {
    default: { models: {} },
    sol: { models: { orchestrator: 'b/nested/model#high', 'mdd-apply': 'b/nested/model#high' } },
  },
});

function host(t) {
  t.mock.method(console, 'error', () => {});
  const f = {
    settings: initial(), storage: new Map(), sessions: new Map(), warnings: [], switchCalls: [],
    current: id => structuredClone(f.sessions.get(id)),
    set: (id, model, extras) => f.sessions.set(id, { id, location, agent: coordinator, model, ...extras }),
  };
  const read = async key => structuredClone(f.storage.get(key));
  const write = async (key, value) => {
    if (f.failSave) throw new Error('storage failure');
    f.storage.set(key, structuredClone(value));
  };
  const error = { error: (type, _, data) => ({ type, data }) };
  let sequence = 0;
  f.start = async () => {
    const rpc = {};
    const profiles = await registerSessionProfiles({
      location,
      storage: { get: read, set: write, remove: async key => { f.storage.delete(key); } },
      rpc: { register: async (_definition, handlers) => {
        for (const [name, handler] of Object.entries(handlers)) rpc[name] = input => handler(input, error);
        return { events: { emit: async (...args) => f.warnings.push(args) } };
      } },
      session: {
        get: async ({ sessionID }) => {
          const value = f.current(sessionID);
          if (!value) throw new Error('unknown session');
          return value;
        },
        create: async ({ model, agent, location }) => {
          const id = `new-${++sequence}`;
          f.set(id, model, { agent, location });
          return f.current(id);
        },
        switchModel: async ({ sessionID, model }) => {
          f.switchCalls.push([sessionID, model]);
          await f.beforeSwitch?.(sessionID);
          f.set(sessionID, model);
        },
      },
      model: {
        default: async () => ({ data: f.noDefault ? null : a }),
        list: async () => ({ data: [
          { ...a, enabled: true, variants: [{ id: 'deep' }, { id: 'low' }] },
          { ...b, enabled: true, variants: [{ id: 'high' }] },
        ] }),
      },
    }, value => value === directory, () => undefined, () => parseSettings(f.settings));
    return { profiles, rpc };
  };
  return f;
}

test('profile bindings survive re-setup, refresh per admission, and latch a changed manual tuple', async t => {
  const f = host(t);
  let { profiles, rpc } = await f.start();
  const { sessionID } = await rpc.choose({ profile: 'sol' });
  f.set('global', a);
  assert.deepEqual(f.current(sessionID).model, b);
  ({ profiles, rpc } = await f.start());
  assert.equal((await rpc.list({ sessionID })).selected, 'sol');
  assert.equal((await rpc.list({ sessionID: 'global' })).selected, undefined);
  f.settings.profiles.sol.models.orchestrator = 'a/nested/model#deep';
  await profiles.prompt(sessionID);
  await profiles.prompt(sessionID);
  await profiles.prompt('global');
  assert.deepEqual(f.switchCalls, [[sessionID, deep]]);
  assert.deepEqual(f.current('global').model, a);
  f.set(sessionID, manual);
  f.settings.profiles.sol.models.orchestrator = 'a/nested/model#low';
  await profiles.prompt(sessionID);
  f.settings.profiles.sol.models.orchestrator = 'b/nested/model#high';
  await profiles.prompt(sessionID);
  assert.deepEqual(f.current(sessionID).model, manual);
  assert.equal(await profiles.child(sessionID, 'mdd-apply'), 'b/nested/model#high');
  await rpc.choose({ sessionID, profile: 'sol' });
  assert.deepEqual(f.current(sessionID).model, b);
  await rpc.choose({ sessionID, profile: null });
  assert.deepEqual(f.current(sessionID).model, a);
  assert.equal(f.storage.size, 0);
});

test('deletion is observational in list and a fresh child marks a non-revivable primary restore', async t => {
  const f = host(t);
  const { rpc, profiles } = await f.start();
  const { sessionID } = await rpc.choose({ profile: 'sol' });
  const sol = f.settings.profiles.sol;
  delete f.settings.profiles.sol;
  f.settings.profiles.default.models['mdd-apply'] = 'a/nested/model#deep';
  assert.deepEqual(await rpc.list({ sessionID }), { names: ['default'], global: 'default', warning: 'profile-deleted' });
  assert.equal(f.warnings.length, 0);
  assert.equal(await profiles.child(sessionID, 'mdd-apply'), 'a/nested/model#deep');
  assert.deepEqual(f.current(sessionID).model, b);
  assert.deepEqual(f.warnings, [['warning', { sessionID, reason: 'profile-deleted' }]]);
  f.settings.profiles.sol = sol;
  await profiles.prompt(sessionID);
  assert.deepEqual(f.current(sessionID).model, a);
  assert.equal((await rpc.list({ sessionID })).selected, undefined);
  assert.equal(f.storage.size, 0);
  await rpc.choose({ sessionID, profile: 'sol' });
  f.set(sessionID, manual);
  delete f.settings.profiles.sol;
  await profiles.prompt(sessionID);
  assert.deepEqual(f.current(sessionID).model, manual);
  assert.equal(f.storage.size, 0);
});

test('ownership, stale names, unavailable variants and malformed state fail closed', async t => {
  const f = host(t);
  const { rpc, profiles } = await f.start();
  f.set('child', a, { parentID: 'root' });
  f.set('foreign', a, { location: { directory: '/other' } });
  f.set('build', a, { agent: 'build' });
  for (const sessionID of ['missing', 'foreign', 'child']) {
    assert.equal((await rpc.list({ sessionID })).data.reason, 'session');
    assert.equal((await rpc.choose({ sessionID, profile: 'sol' })).data.reason, 'session');
  }
  assert.equal((await rpc.choose({ sessionID: 'build', profile: 'sol' })).data.reason, 'agent');
  assert.equal((await rpc.choose({ profile: 'toString' })).data.reason, 'profile');
  f.settings.profiles.sol.models.orchestrator = 'b/nested/model#missing';
  assert.equal((await rpc.choose({ profile: 'sol' })).data.reason, 'model');
  assert.equal(f.sessions.size, 3);
  const sessionID = 'root';
  f.set(sessionID, a);
  f.storage.set(`session-profile/v1/${sessionID}`, { name: 'sol', manual: 'false' });
  await profiles.prompt(sessionID);
  assert.deepEqual(f.switchCalls, []);
  f.settings = initial();
  await rpc.choose({ sessionID, profile: 'sol' });
  f.settings = {};
  assert.equal((await rpc.list({ sessionID })).data.reason, 'settings');
  await profiles.prompt(sessionID);
  assert.equal(f.warnings.length, 0);
  assert.deepEqual(f.current(sessionID).model, b);
  f.settings = initial();
  assert.equal((await rpc.list({ sessionID })).selected, 'sol');
  await profiles.deleted(sessionID);
  assert.equal(f.storage.size, 0);
});

test('serialization is session scoped and a storage failure rolls back a switch before retry', async t => {
  const f = host(t);
  const { rpc, profiles } = await f.start();
  f.set('one', a);
  f.set('two', a);
  await rpc.choose({ sessionID: 'one', profile: 'sol' });
  f.settings.profiles.sol.models.orchestrator = 'a/nested/model#deep';
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  f.beforeSwitch = async id => { if (id === 'one') { entered.resolve(); await gate.promise; } };
  const prompt = profiles.prompt('one');
  await entered.promise;
  const reset = rpc.choose({ sessionID: 'one', profile: null });
  assert.equal((await rpc.choose({ sessionID: 'two', profile: 'sol' })).selected, 'sol');
  assert.deepEqual(f.current('one').model, b);
  gate.resolve();
  await Promise.all([prompt, reset]);
  assert.deepEqual(f.current('one').model, a);
  f.failSave = true;
  assert.deepEqual((await rpc.choose({ sessionID: 'one', profile: 'sol' })).data, { reason: 'save', sessionID: 'one' });
  assert.deepEqual(f.current('one').model, a);
  assert.equal((await rpc.list({ sessionID: 'one' })).selected, undefined);
  const failedCreation = await rpc.choose({ profile: 'sol' });
  assert.equal(failedCreation.data.reason, 'save');
  assert.ok(f.sessions.has(failedCreation.data.sessionID));
  f.failSave = false;
  assert.equal((await rpc.choose({ sessionID: 'one', profile: 'sol' })).selected, 'sol');
});

test('without a native fallback, a required restore is reported rather than leaving a false reset', async t => {
  const f = host(t);
  f.noDefault = true;
  const { rpc, profiles } = await f.start();
  const { sessionID } = await rpc.choose({ profile: 'sol' });
  assert.deepEqual(f.current(sessionID).model, b);
  assert.equal((await rpc.choose({ sessionID, profile: null })).data.reason, 'model');
  assert.equal((await rpc.list({ sessionID })).selected, 'sol');
  assert.deepEqual(f.switchCalls, []);
  f.settings.profiles.default.models.orchestrator = 'a/nested/model';
  delete f.settings.profiles.sol.models.orchestrator;
  await profiles.prompt(sessionID);
  assert.deepEqual(f.current(sessionID).model, a);
});
