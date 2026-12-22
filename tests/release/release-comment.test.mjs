import assert from 'node:assert/strict';
import test from 'node:test';
import { main, upsertComment } from '../../scripts/release-comment.mjs';

const marker = '<!-- mdd-release-preview -->';
const bot = { login: 'github-actions[bot]', type: 'Bot' };
const number = 9;

test('sticky identity requires the first-line marker and exact bot author; the lowest matching id wins', async () => {
  const body = `${marker}\nnew content`;
  const others = [
    { id: 1, body: marker, user: { ...bot, type: 'User' } },
    { id: 2, body: marker, user: { ...bot, login: 'different[bot]' } },
    { id: 3, body: `other text\n${marker}`, user: bot },
  ];
  let existing = others;
  const writes = [];
  const client = {
    listIssueComments: async () => existing,
    getPull: async () => ({ number }),
    createIssueComment: async (...args) => writes.push(['POST', ...args]),
    updateIssueComment: async (...args) => writes.push(['PATCH', ...args]),
  };
  await upsertComment(client, number, body, () => true);
  existing = [...others, { id: 7, body: marker, user: bot }, { id: 4, body: marker, user: bot }];
  await upsertComment(client, number, body, () => true);
  assert.deepEqual(writes, [['POST', number, body], ['PATCH', 4, body]]);
});

test('CLI help does not need environment or dependencies; bad usage exits 2', async () => {
  const messages = [];
  const bindings = { env: {}, stdout: text => messages.push(text), stderr: text => messages.push(text) };
  assert.equal(await main(['--help'], bindings), 0);
  assert.match(messages.at(-1), /Uso: node scripts\/release-comment\.mjs/);
  assert.equal(await main(['--unknown'], bindings), 2);
  assert.equal(await main([], bindings), 2);
  assert.match(messages.at(-1), /GITHUB_REPOSITORY/);
});
