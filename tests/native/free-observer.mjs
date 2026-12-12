// Loaded in the private host; observes native hooks without replacing or vetoing subagent.
export function observer({ url, nonce, version, plugin }) {
  async function emit(type, data = {}) {
    const result = await fetch(`${url}/observe`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'x-mdd-fixture': nonce },
      body: JSON.stringify({ type, ...data }),
      signal: AbortSignal.timeout(3000),
    });
    if (!result.ok) throw new Error('Fixture observer rejected hook evidence');
  }

  return {
    id: 'mdd-fixture-observer',
    async setup(ctx) {
      const dispose = await plugin.setup(ctx);
      await ctx.session.hook('context', event => emit('context', {
        sessionID: event.sessionID, agent: event.agent, system: event.system,
      }));
      await ctx.session.hook('model.request', event => {
        if (event.baseURL && ![`${url}/v1`, `${url}/v1/`].includes(event.baseURL)) {
          throw new Error('Unexpected model base URL');
        }
        event.headers['x-mdd-fixture'] = nonce;
        event.headers['x-mdd-session'] = event.sessionID;
        event.headers['x-mdd-kind'] = event.kind;
      });
      await ctx.session.hook('http.request', ({ request }) => {
        if (request.url !== `${url}/v1/chat/completions`) throw new Error('Unexpected model HTTP target');
      });
      await ctx.session.hook('retry', event => { event.decision = { retry: false }; });
      for (const hook of ['execute.before', 'execute.after']) {
        await ctx.tool.hook(hook, event => {
          if (event.tool !== 'subagent') return;
          return emit(hook, {
            parent: event.sessionID, id: event.id, agent: event.agent, prompt: event.input?.prompt,
            status: event.status,
            child: event.result?.output?.sessionID ?? event.result?.metadata?.sessionID,
          });
        });
      }
      await emit('observer-ready', { version, plugin: plugin.id });
      return dispose;
    },
  };
}
