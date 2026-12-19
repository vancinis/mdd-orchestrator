import type { Plugin } from '@opencode/plugin/tui';
import { sameModel, sessionProfileRpc } from './session-profile-rpc.js';

const GLOBAL = '';
const DELETED = 'El perfil de MDD ya no existe. Se usará el perfil global.';
const errors = {
  settings: 'La configuración global de MDD no se puede leer. Revisala y volvé a abrir /mdd-profile.',
  session: 'El perfil solo puede cambiarse en una sesión principal de esta ubicación.',
  agent: 'Activá mdd-orchestrator en esta sesión y confirmá la selección del agente antes de cambiar el perfil.',
  profile: 'El perfil ya no está disponible. Volvé a abrir /mdd-profile.',
  model: 'El modelo o variante del perfil no está disponible, o no hay un modelo al que volver.',
  conflict: 'El agente o modelo cambió durante la selección. Volvé a abrir /mdd-profile.',
  save: 'No se pudo guardar el perfil. Revisá el estado de la sesión antes de reintentar.',
  failed: 'No se pudo completar la operación. Revisá el estado y volvé a abrir /mdd-profile.',
};

export default {
  id: 'mdd-profile',
  setup(context) {
    const { client, data, ui } = context;
    const rpc = client.rpc(sessionProfileRpc);
    const location = () => context.location ?? data.location.default();
    const sameLocation = (left: ReturnType<typeof location>, right: ReturnType<typeof location>) =>
      left.directory === right.directory && left.workspaceID === right.workspaceID;
    let active = true;
    let busy = false;
    const toast = (message: string, variant: 'warning' | 'success' | 'error' = 'warning') => {
      if (active) ui.toast.show({ title: 'Perfil de MDD', message, variant });
    };
    async function run() {
      if (!active || busy) return;
      const route = ui.router.current();
      if (route.type !== 'home' && route.type !== 'session') return;
      const sessionID = route.type === 'session' ? route.sessionID : undefined;
      const at = location();
      const stillHere = () => {
        const current = ui.router.current();
        return active && current.type === route.type &&
          (current.type !== 'session' || current.sessionID === sessionID) && sameLocation(location(), at);
      };
      const scope = sessionID ? { sessionID } : {};
      let updated: string | undefined;
      let choosing = false;
      busy = true;
      try {
        const status = await rpc.list(scope, { location: at });
        if (!stillHere()) return;
        if (status.warning) toast(DELETED);
        const value = await ui.dialog.select({
          title: 'Perfil de MDD para esta sesión',
          current: status.selected ?? GLOBAL,
          options: [
            { title: `Usar perfil global (${status.global})`, value: GLOBAL },
            ...status.names.map(name => ({ title: name, value: name })),
          ],
        });
        if (value === undefined || (!sessionID && value === GLOBAL) || !stillHere()) return;
        if (sessionID) {
          const stored = await client.session.get({ sessionID });
          if (!stillHere()) return;
          if (stored.agent !== 'mdd-orchestrator') { toast(errors.agent); return; }
          const draft = ui.model.current();
          if (draft && stored.model && !sameModel(
            { providerID: draft.providerID, id: draft.modelID, ...(draft.variant !== undefined && { variant: draft.variant }) },
            stored.model,
          )) {
            toast('Hay un modelo o variante sin confirmar en el borrador. Confirmá o descartá ese cambio y volvé a abrir /mdd-profile.');
            return;
          }
        }
        choosing = true;
        const result = await rpc.choose({ ...scope, profile: value === GLOBAL ? null : value }, { location: at });
        updated = result.sessionID;
        if (!stillHere()) return;
        await data.session.sync(result.sessionID);
        if (!stillHere()) return;
        if (!sessionID) ui.router.navigate({ type: 'session', sessionID: result.sessionID });
        if (result.warning) toast(DELETED);
        else toast(result.selected ? `Perfil seleccionado: ${result.selected}` : 'Se usará el perfil global.', 'success');
      } catch (error) {
        if (!stillHere()) return;
        if (updated) {
          toast(`Se cambió el perfil de la sesión ${updated}, pero no se pudo sincronizar. Abrí esa sesión antes de reintentar.`, 'error');
          return;
        }
        const detail = sessionProfileRpc.methods.choose.errors.selection.safeParse(
          error && typeof error === 'object' && 'type' in error && error.type === 'selection' && 'data' in error ? error.data : undefined,
        );
        if (detail.success) {
          const { reason, sessionID: affected } = detail.data;
          toast(`${errors[reason]}${affected ? ` Sesión: ${affected}.` : ''}`, 'error');
        } else {
          // Unknown completion is not safe to retry automatically, especially from home.
          if (choosing && sessionID) await rpc.list(scope, { location: at }).catch(() => {});
          if (stillHere()) toast(choosing && !sessionID
            ? 'No se pudo confirmar el cambio. Revisá la lista de sesiones antes de reintentar.'
            : errors.failed, 'error');
        }
      } finally {
        busy = false;
      }
    }
    context.keymap.layer(() => ({
      mode: 'global',
      commands: [{ id: 'mdd.session-profile', title: 'Seleccionar perfil de MDD', palette: true,
        slash: { name: 'mdd-profile' }, run }],
    }));
    const stop = rpc.events.on('warning', event => {
      const route = ui.router.current();
      if (event.location && sameLocation(location(), event.location) &&
          route.type === 'session' && route.sessionID === event.data.sessionID && event.data.reason === 'profile-deleted')
        toast(DELETED);
    });
    return () => { active = false; stop(); };
  },
} satisfies Plugin.Definition;
