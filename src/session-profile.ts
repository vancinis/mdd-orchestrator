import { Model } from '@opencode/plugin';
import type { Plugin } from '@opencode/plugin';
import { z } from 'zod';
import { loadGlobalSettings } from './config/global-settings.js';
import { activeProfile, agentFor, MODEL_ROLES, NATIVE_SUBAGENTS } from './settings.js';
import type { NamedProfile, Settings } from './settings.js';
import { sameModel, sessionProfileRpc } from './session-profile-rpc.js';

export const COORDINATOR = agentFor('orchestrator');
type Context = Pick<Parameters<Plugin.Plugin['setup']>[0], 'location' | 'model' | 'rpc' | 'session' | 'storage'>;
const ref = z.strictObject({ providerID: z.string().min(1), id: z.string().min(1), variant: z.string().min(1).optional() });
const binding = z.strictObject({
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/).nullable(), // null: pending primary restore
  lastApplied: ref.optional(),
  fallback: ref.optional(),
  manual: z.boolean(),
});
type Ref = { providerID: string; id: string; variant?: string };
type Binding = { name: string | null; manual: boolean; lastApplied?: Ref | undefined; fallback?: Ref | undefined };
type Session = Awaited<ReturnType<Context['session']['get']>>;
type Reason = z.infer<typeof sessionProfileRpc.methods.choose.errors.selection>['reason'];
class SelectionError extends Error {
  constructor(readonly reason: Reason, readonly sessionID?: string) { super(reason); }
}

const key = (sessionID: string) => `session-profile/v1/${sessionID}`;
const normalize = (model: z.infer<typeof ref> | undefined): Ref | undefined => model && ({
  providerID: model.providerID, id: model.id,
  ...(model.variant && model.variant !== 'default' ? { variant: model.variant } : {}),
});
const configured = (value: string | undefined) => value ? normalize(Model.Ref.parse(value)) : undefined;
const format = (model?: Ref) => model && `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ''}`;
const hasProfile = (settings: Settings, name: string) => Object.hasOwn(settings.profiles, name);

export async function registerSessionProfiles(
  ctx: Context,
  inLocation: (directory: string) => boolean,
  originalChildModel: (agent: string) => string | undefined,
  load = loadGlobalSettings,
) {
  const location = { directory: ctx.location.directory };
  const queue = new Map<string, Promise<unknown>>();
  function serial<T>(sessionID: string, run: () => Promise<T>): Promise<T> {
    const next = (queue.get(sessionID) ?? Promise.resolve()).catch(() => {}).then(run);
    queue.set(sessionID, next);
    return next.finally(() => { if (queue.get(sessionID) === next) queue.delete(sessionID); });
  }
  const warn = (reason: string) => console.error(`MDD: perfiles de sesión (${reason}).`);
  function settings() {
    try { return load(); }
    catch { throw new SelectionError('settings'); }
  }
  async function root(sessionID: string) {
    const session = await ctx.session.get({ sessionID }).catch(() => undefined);
    if (!session || session.parentID || !inLocation(session.location.directory)) throw new SelectionError('session');
    return session;
  }
  async function read(sessionID: string) {
    const value = await ctx.storage.get(key(sessionID));
    if (value === undefined) return undefined;
    const parsed = binding.safeParse(value);
    if (!parsed.success) { warn('invalid-binding'); return undefined; }
    return { ...parsed.data, lastApplied: normalize(parsed.data.lastApplied), fallback: normalize(parsed.data.fallback) };
  }
  async function write(sessionID: string, value?: Binding) {
    if (!value) return ctx.storage.remove(key(sessionID));
    const { name, lastApplied, fallback, manual } = value;
    await ctx.storage.set(key(sessionID), { name, manual, ...(lastApplied && { lastApplied }), ...(fallback && { fallback }) });
  }
  async function nativeDefault() {
    const { data } = await ctx.model.default({ location });
    return data ? normalize(data) : undefined;
  }
  async function validate(model: Ref) {
    const { data } = await ctx.model.list({ location, types: ['chat'] });
    const match = data.find(candidate => candidate.providerID === model.providerID && candidate.id === model.id);
    if (!match || !match.enabled || (model.variant && !match.variants.some(variant => variant.id === model.variant)))
      throw new SelectionError('model');
  }
  async function update(session: Session, target: Ref | undefined, next?: Binding) {
    const sessionID = session.id;
    const prior = normalize(session.model);
    const changed = target && !sameModel(target, prior);
    if (changed) await validate(target);
    const current = await root(sessionID);
    if (current.agent !== COORDINATOR || !sameModel(current.model, prior)) throw new SelectionError('conflict');
    if (changed) await ctx.session.switchModel({ sessionID, model: target });
    try { await write(sessionID, next); }
    catch {
      if (changed && prior) {
        try {
          const current = await root(sessionID);
          if (current.agent === COORDINATOR && sameModel(current.model, target))
            await ctx.session.switchModel({ sessionID, model: prior });
        } catch { warn('restore-after-save'); }
      }
      warn('save');
      throw new SelectionError('save', sessionID);
    }
  }
  const primary = (current: Settings, selected?: NamedProfile) =>
    configured(selected?.models.orchestrator ?? activeProfile(current).models.orchestrator);

  const registration = await ctx.rpc.register(sessionProfileRpc, {
    async list({ sessionID }, rpc) {
      try {
        if (sessionID) await root(sessionID);
        const pin = sessionID ? await read(sessionID) : undefined;
        const current = settings();
        const selected = pin?.name && hasProfile(current, pin.name) ? pin.name : undefined;
        return { names: Object.keys(current.profiles), global: current.activeProfile,
          ...(selected ? { selected } : pin ? { warning: 'profile-deleted' as const } : {}) };
      } catch (error) {
        return rpc.error('selection', 'MDD session profile list failed.', { reason: error instanceof SelectionError ? error.reason : 'failed' });
      }
    },
    async choose({ sessionID, profile }, rpc) {
      const choose = async () => {
        const session = sessionID ? await root(sessionID) : undefined;
        if (session && session.agent !== COORDINATOR) throw new SelectionError('agent');
        const current = settings();
        if (profile !== null && !hasProfile(current, profile)) throw new SelectionError('profile');
        const old = sessionID ? await read(sessionID) : undefined;
        if (profile === null && (!session || !old)) {
          if (!session) throw new SelectionError('session');
          return { sessionID: session.id };
        }
        const fallback = old ? old.fallback : normalize(session?.model) ?? await nativeDefault();
        const target = primary(current, profile === null ? undefined : current.profiles[profile]) ?? fallback;
        if (session) {
          if (!target && (old || profile === null)) throw new SelectionError('model');
          const next = profile === null ? undefined : { name: profile, fallback, lastApplied: target, manual: false };
          await update(session, target, next);
          return { sessionID: session.id, ...(profile !== null && { selected: profile }) };
        }
        if (target) await validate(target);
        const created = await ctx.session.create({ location, agent: COORDINATOR, ...(target && { model: target }) });
        try { await write(created.id, { name: profile, fallback, lastApplied: normalize(created.model ?? target), manual: false }); }
        catch { warn('save-after-create'); throw new SelectionError('save', created.id); }
        return { sessionID: created.id, ...(profile !== null && { selected: profile }) };
      };
      try { return await (sessionID ? serial(sessionID, choose) : choose()); }
      catch (error) {
        return rpc.error('selection', 'MDD session profile update failed.', error instanceof SelectionError
          ? { reason: error.reason, ...(error.sessionID && { sessionID: error.sessionID }) } : { reason: 'failed' });
      }
    },
  });

  async function reconcileDeletion(sessionID: string, pin: Binding, current: Settings): Promise<Binding> {
    if (!pin.name || hasProfile(current, pin.name)) return pin;
    const pending = { ...pin, name: null };
    await write(sessionID, pending);
    warn('profile-deleted');
    try { await registration.events.emit('warning', { sessionID, reason: 'profile-deleted' }); }
    catch { warn('warning-delivery'); }
    return pending;
  }
  return {
    async prompt(sessionID: string) {
      await serial(sessionID, async () => {
        const pin = await read(sessionID);
        if (!pin) return;
        const session = await root(sessionID);
        if (session.agent !== COORDINATOR) return;
        const current = settings();
        let next = await reconcileDeletion(sessionID, pin, current);
        if (!next.lastApplied && !next.fallback && !next.manual && session.model) {
          const model = normalize(session.model);
          next = { ...next, fallback: model, lastApplied: model };
        }
        if (next.manual || !sameModel(session.model, next.lastApplied)) {
          if (next.name === null) await write(sessionID);
          else if (!next.manual) await write(sessionID, { ...next, manual: true });
          return;
        }
        const target = primary(current, next.name === null ? undefined : current.profiles[next.name]) ?? next.fallback;
        if (!target && next.name === null && !session.model) { await write(sessionID); return; }
        if (!target && session.model) throw new SelectionError('model');
        if (next.name !== null && sameModel(target, next.lastApplied) && next === pin) return;
        await update(session, target, next.name === null ? undefined : { ...next, lastApplied: target });
      }).catch(error => warn(error instanceof SelectionError ? error.reason : 'admission'));
    },
    async child(sessionID: string, agent: string, startup: Settings | undefined) {
      return serial(sessionID, async () => {
        const pin = await read(sessionID);
        const native = NATIVE_SUBAGENTS.find(candidate => candidate === agent);
        const role = MODEL_ROLES.find(candidate => agentFor(candidate) === agent && candidate !== 'orchestrator');
        const startupProfile = startup && activeProfile(startup);
        const get = (profile?: NamedProfile) => native ? profile?.subagentModels?.[native] : role ? profile?.models[role] : undefined;
        const ordinary = native ? get(startupProfile) : undefined;
        if (!pin) return ordinary;
        const session = await root(sessionID);
        let current: Settings;
        try { current = settings(); }
        catch { warn('settings'); return ordinary; }
        // An unavailable store must not resurrect a deleted profile for this launch.
        const selected = pin.name !== null && hasProfile(current, pin.name) ? current.profiles[pin.name] : undefined;
        if (pin.name !== null && !selected) {
          await reconcileDeletion(sessionID, pin, current).catch(() => warn('delete-save'));
        }
        const latest = get(selected) ?? get(activeProfile(current));
        if (latest) return latest;
        if (role && get(startupProfile)) return originalChildModel(agent) ?? format(normalize(session.model) ?? await nativeDefault());
        return undefined;
      }).catch(error => {
        warn(error instanceof SelectionError ? error.reason : 'child');
        const native = NATIVE_SUBAGENTS.find(candidate => candidate === agent);
        return native && startup && activeProfile(startup).subagentModels?.[native];
      });
    },
    async deleted(sessionID: string) {
      await serial(sessionID, () => write(sessionID)).catch(() => warn('cleanup'));
    },
  };
}

export function childTarget(event: { readonly agent: string; readonly tool: string; input: unknown }) {
  if (event.agent !== COORDINATOR || event.tool !== 'subagent' ||
      typeof event.input !== 'object' || event.input === null || Array.isArray(event.input)) return;
  const input = event.input as Record<string, unknown>;
  if (typeof input.agent !== 'string' || input.agent === COORDINATOR ||
      !NATIVE_SUBAGENTS.some(agent => agent === input.agent) && !MODEL_ROLES.some(role => agentFor(role) === input.agent)) return;
  // The host normalizes empty optional strings to omission.
  if ((input.model !== undefined && input.model !== '') || (input.sessionID !== undefined && input.sessionID !== '')) return;
  return { agent: input.agent, input };
}
