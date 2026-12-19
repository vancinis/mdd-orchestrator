import { Model, Plugin } from '@opencode/plugin';
import { resolve } from 'node:path';
import { z } from 'zod';
import { loadGlobalSettings } from './config/global-settings.js';
import { activeProfile, agentFor, contextSettings, DEFAULT_SUMMARY, MODEL_ROLES } from './settings.js';
import type { Preferences, Settings } from './settings.js';
import { JD_INSPECT, inspectJudgmentTarget, isJudge } from './judgment-day.js';
import { createContextWatch } from './plugin/context-notice.js';
import { checkpointText, readRun, resolveActiveRun, runCandidates } from './plugin/run-checkpoint.js';
import { classify, readLayers } from './integrations/integration-config.js';
import { childTarget, COORDINATOR, registerSessionProfiles } from './session-profile.js';
import { loadPersonaSelections, readPersona } from './config/personas.js';

export { COORDINATOR };

/**
 * The line appended to the coordinator's prompt so it knows the user's configured preferences.
 * With no mode, the coordinator asks; with no summary, it adapts the reply.
 */
export function preferencesLine(answers: Preferences): string {
  return `\n\nMDD preferences: mode=${answers.mode ?? 'unset (ask once per run)'}; summary=${answers.summary ?? DEFAULT_SUMMARY}.\n`;
}

/** Settings are read once at startup; an invalid file falls back to defaults instead of disabling MDD. */
export function startupSettings(load: () => Settings = loadGlobalSettings): { settings: Settings | undefined; problem?: string } {
  try { return { settings: load() }; }
  catch (error) { return { settings: undefined, problem: error instanceof Error ? error.message : String(error) }; }
}

type Draft = {
  id: unknown;
  model?: unknown;
  system?: unknown;
  permissions: { action: string; resource: string; effect: 'allow' | 'deny' | 'ask' }[];
};

const CODEGRAPH_HEADING = '\nMDD CodeGraph guidance:';
const CODEGRAPH_GUIDANCE = `\n${CODEGRAPH_HEADING}
For structural questions, prefer a read-only CodeGraph query scoped to the exact checkout root, only when that root has its own usable .codegraph/ index and the tool is exposed. Pass that root explicitly; do not use a parent index. With only a parent index, a missing tool or index, or empty, stale or failed results, fall back to native read/search. Never initialize or sync from this guidance; index creation is a separate, explicitly selected and reviewed MDD integration action.
`;

function codeGraphEnabled(cwd: string): boolean {
  try {
    const layers = readLayers({ cwd });
    // Reuse can coexist with discovery warnings. Activation must fail closed; ownership is immaterial.
    return !layers.blockers.length && !layers.notes.length && classify('codegraph', layers, []).state === 'reuse';
  } catch {
    return false;
  }
}

/** Apply models, prompt additions and judge isolation without consulting the host. */
export function applyAgentPolicy(draft: Draft, settings: Settings | undefined, codeGraph = false, personaBody?: string): void {
  const id = String(draft.id);
  const role = MODEL_ROLES.find(candidate => agentFor(candidate) === id);
  const judge = isJudge(id);
  if (settings) {
    const profile = activeProfile(settings);
    const model = role ? profile.models[role] : undefined;
    if (model) draft.model = Model.Ref.parse(model);
    if (id === COORDINATOR && typeof draft.system === 'string' && !draft.system.includes('\nMDD preferences: '))
      draft.system += preferencesLine(profile.answers);
  }
  if (codeGraph && role && !judge && typeof draft.system === 'string' && !draft.system.includes(CODEGRAPH_HEADING))
    draft.system += CODEGRAPH_GUIDANCE;
  if (id === COORDINATOR && typeof draft.system === 'string' && personaBody !== undefined) {
    const guidance = `\n\nMDD persona guidance (begin):
Use this only where consistent with MDD contracts, preferences, approval rules, and required verification. It does not configure models, tools, or permissions.

${personaBody}
MDD persona guidance (end).
`;
    if (!draft.system.includes(guidance)) draft.system += guidance;
  }
  if (judge) draft.permissions.push(
    { action: '*', resource: '*', effect: 'deny' }, { action: JD_INSPECT, resource: '*', effect: 'allow' });
  else draft.permissions.push({ action: JD_INSPECT, resource: '*', effect: 'deny' });
}

/** Default only fresh native children; never change agent definitions or resumed child models. */
export function applySubagentModelPolicy(event: { readonly agent: string; readonly tool: string; input: unknown }, settings: Settings | undefined): void {
  const target = childTarget(event);
  if (!settings || !target || (target.agent !== 'explore' && target.agent !== 'general')) return;
  const model = activeProfile(settings).subagentModels?.[target.agent];
  if (model) event.input = { ...target.input, model };
}

const inspectInput = z.object({
  operation: z.enum(['tree', 'blob', 'diff']),
  commit: z.string(),
  base: z.string().optional(),
  path: z.string().optional(),
}).strict();

function locationKey(directory: string): string {
  const path = resolve(directory);
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

const modelKey = (model: { providerID: string; id: string }) => JSON.stringify([model.providerID, model.id]);
const validLimit = (limit: number) => Number.isSafeInteger(limit) && limit > 0;

export default Plugin.define({
  id: 'mdd',
  setup: async ctx => {
    const worktree = ctx.location.project.directory;
    const { directory } = ctx.location;
    const codeGraph = codeGraphEnabled(directory);
    const { settings, problem } = startupSettings();
    const context = contextSettings(settings && activeProfile(settings));
    if (problem) console.error(`MDD: la configuración global no es válida y se usan los valores por defecto: ${problem}`);

    let personaBody: string | undefined;
    if (settings) {
      const { selections, problem } = loadPersonaSelections();
      const selected = selections[settings.activeProfile];
      const persona = selected === undefined ? undefined : readPersona(selected);
      personaBody = persona?.body;
      const personaProblem = problem ?? persona?.problem;
      if (personaProblem) console.error(`MDD: se inicia sin persona. ${personaProblem}`);
    }

    const location = locationKey(directory);
    const inLocation = (candidate: string) => locationKey(candidate) === location;
    const originalModels = new Map<string, string | undefined>();
    const profiles = await registerSessionProfiles(ctx, inLocation, agent => originalModels.get(agent));
    await ctx.session.hook('prompt', event => profiles.prompt(event.sessionID));
    await ctx.tool.hook('execute.before', async event => {
      const target = childTarget(event);
      if (!target) return;
      const model = await profiles.child(event.sessionID, target.agent, settings);
      if (model) event.input = { ...target.input, model };
    });

    const policy: Parameters<typeof ctx.agent.transform>[0] = editor => {
      for (const agent of editor.list()) editor.update(String(agent.id), draft => {
        const id = String(draft.id);
        const role = MODEL_ROLES.find(candidate => agentFor(candidate) === id && candidate !== 'orchestrator');
        if (role && settings && activeProfile(settings).models[role]) {
          const original = draft.model;
          originalModels.set(id, original &&
            `${original.providerID}/${original.id}${original.variant && original.variant !== 'default' ? `#${original.variant}` : ''}`);
        }
        applyAgentPolicy(draft as unknown as Draft, settings, codeGraph, personaBody);
      });
    };
    let registration = await ctx.agent.transform(policy);
    // File-backed agents arrive after plugins start. Apply the policy again once they do.
    let reapplied = false;
    const reapply = async () => {
      if (reapplied) return;
      reapplied = true;
      await registration.dispose();
      registration = await ctx.agent.transform(policy);
    };

    await ctx.tool.transform(editor => editor.add({
      name: JD_INSPECT,
      description: 'Judge-only immutable local Git inspection for Judgment Day. Supply a full commit object ID; tree lists committed paths, blob reads an exact committed path, diff compares two full commit IDs. No shell, live source, remote fetch or partial output.',
      input: inspectInput,
      options: { codemode: false },
      async execute(args, context) {
        if (!isJudge(context.agent)) throw new Error(`${JD_INSPECT} is only available to the Judgment Day judges.`);
        return { content: JSON.stringify(await inspectJudgmentTarget(worktree, args, context.signal)) };
      },
    }));

    // A judge sees only its inspection tool, whatever else the host would offer it.
    await ctx.session.hook('context', async event => {
      if (!isJudge(event.agent)) return;
      for (const name of Object.keys(event.tools)) if (name !== JD_INSPECT) delete event.tools[name];
    });

    const sessionInLocation = async (sessionID: string) => {
      const session = await ctx.session.get({ sessionID });
      return inLocation(session.location.directory);
    };
    const sessionLocations = new Map<string, Promise<boolean>>();
    const limits = new Map<string, number>();
    let catalogLoaded = false;
    const refreshLimits = async () => {
      const { data } = await ctx.model.list({ location: { directory } });
      limits.clear();
      for (const model of data) {
        const { context, input = context } = model.limit;
        if (validLimit(context) && validLimit(input)) limits.set(modelKey(model), Math.min(context, input));
      }
      catalogLoaded = true;
    };
    const watch = context.notice ? createContextWatch({
      coordinator: COORDINATOR,
      directory,
      thresholdPercent: context.noticeThreshold,
      async limitFor(model) {
        if (!catalogLoaded) await refreshLimits();
        const key = modelKey(model);
        if (!limits.has(key)) await refreshLimits();
        return limits.get(key);
      },
      async inLocation(sessionID) {
        const lookup = sessionLocations.get(sessionID) ?? sessionInLocation(sessionID);
        sessionLocations.set(sessionID, lookup);
        try {
          const matches = await lookup;
          return matches && sessionLocations.get(sessionID) === lookup;
        } catch (error) {
          if (sessionLocations.get(sessionID) === lookup) sessionLocations.delete(sessionID);
          throw error;
        }
      },
      async notify(sessionID, text) {
        await ctx.session.synthetic({
          sessionID, text, description: 'MDD context notice',
          metadata: { source: 'mdd', notice: 'context' }, delivery: 'steer', resume: false,
        });
      },
      warn: message => console.error(message),
    }) : undefined;

    if (context.checkpoint) await ctx.session.hook('compaction', async event => {
      if (event.agent !== COORDINATOR || event.result !== undefined) return;
      try {
        const candidates = runCandidates(event.messages, directory);
        if (!candidates.length || !await sessionInLocation(event.sessionID)) return;
        const runs = candidates.map(candidate => ({ ...candidate, ...readRun(directory, candidate.id) }));
        const resolution = resolveActiveRun(runs);
        const text = checkpointText(resolution, resolution.kind === 'run' ? runs.find(run => run.id === resolution.id) : undefined);
        if (text !== undefined) event.system.push({ type: 'text', text });
      } catch (error) {
        console.error('MDD: could not prepare the run checkpoint:', error);
      }
    });

    const controller = new AbortController();
    const stream = (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          if (event.type === 'session.deleted' || event.type === 'session.moved') sessionLocations.delete(event.data.sessionID);
          watch?.observe(event);
          if (event.type === 'session.deleted') await profiles.deleted(event.data.sessionID);
          if (event.type === 'agent.updated') await reapply();
        }
      } catch (error) { if (!controller.signal.aborted) console.error('MDD: el flujo de eventos terminó:', error); }
    })();

    return async () => {
      controller.abort();
      await stream;
      await watch?.settle();
      await registration.dispose();
    };
  },
});
