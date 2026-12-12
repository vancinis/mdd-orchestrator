import { once } from 'node:events';
import { createServer } from 'node:http';

export const childPrompt = 'mdd-native-child';

async function json(req) {
  let text = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 1_000_000) throw new Error('Oversized fixture request');
  }
  return JSON.parse(text);
}

function completion(res, delta, finish, stream) {
  const base = { id: 'fixture-completion', created: 1, model: 'fixture' };
  if (!stream) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [
      { index: 0, message: { role: 'assistant', content: null, ...delta }, finish_reason: finish },
    ] }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const [part, reason] of [[{ role: 'assistant', ...delta }, null], [{}, finish]]) {
    res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [
      { index: 0, delta: part, finish_reason: reason },
    ] })}\n\n`);
  }
  res.end('data: [DONE]\n\n');
}

export async function startProvider({ nonce, record, fail, next, observe }) {
  let held;
  let closing = false;
  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/check') return res.end(nonce);
      if (req.method !== 'POST' || req.headers['x-mdd-fixture'] !== nonce) {
        throw new Error('Unexpected loopback request');
      }
      const body = await json(req);
      if (req.url === '/observe') {
        observe(body);
        return res.writeHead(204).end();
      }
      const sessionID = req.headers['x-mdd-session'];
      const kind = req.headers['x-mdd-kind'];
      if (req.url !== '/v1/chat/completions' || !sessionID || body.model !== 'fixture') {
        throw new Error('Unexpected fixture protocol, model or missing native request identity');
      }
      if (kind === 'title' || kind === 'generate') {
        record('auxiliary-request', { sessionID, kind });
        return completion(res, { content: 'Fixture' }, 'stop', body.stream);
      }
      if (kind !== 'primary' || !Array.isArray(body.messages)) throw new Error('Unexpected request kind');
      const user = body.messages.findLast(message => message.role === 'user');
      const text = typeof user?.content === 'string' ? user.content : user?.content?.map(p => p.text).join('');
      if (text === childPrompt) {
        if (held || closing) throw new Error('Duplicate or late child request');
        held = { sessionID, res };
        res.once('close', () => {
          if (held?.res === res) {
            held = undefined;
            if (!closing) fail(new Error('Child disconnected while held'));
          }
        });
        record('barrier-entered', { sessionID });
        return;
      }
      record('primary-wire-system', {
        sessionID,
        messages: body.messages.filter(message => ['system', 'developer'].includes(message.role)),
      });
      const calls = await next(sessionID, body.tools);
      if (closing || res.destroyed) return;
      if (!calls.length) return completion(res, { content: 'Control observed' }, 'stop', body.stream);
      record('scripted-tool-response', { sessionID, calls });
      completion(res, { tool_calls: calls }, 'tool_calls', body.stream);
    } catch (error) {
      if (!closing) fail(error);
      res.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    get heldChild() { return held?.sessionID; },
    async close() {
      closing = true;
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
