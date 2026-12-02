import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { parseCompletion, planUpdate } from './document.mjs';
import { webhookServer } from './server.mjs';

const config = { projectId: 'plantshop', tabId: 't.blog', signingSecret: 'test-only' };
const event = {
  event_name: 'item:completed',
  triggered_at: '2026-12-03T01:45:00Z',
  event_data: { id: 'task', project_id: 'plantshop', content: 'Draw tiger 🐯',
    completed_at: '2026-12-03T01:44:00Z' },
};
const completion = parseCompletion(event, config.projectId);

function documentFixture(lines = [''], namedRanges = {}) {
  let cursor = 1;
  const content = lines.map(line => {
    const text = line + '\n';
    const startIndex = cursor;
    cursor += text.length;
    return {
      startIndex, endIndex: cursor,
      paragraph: {
        elements: [{ textRun: { content: text } }],
        paragraphStyle: { namedStyleType: line.endsWith(', 2026') ? 'HEADING_2' : 'NORMAL_TEXT' },
        ...(line === 'Previous task' ? { bullet: { listId: 'existing' } } : {}),
      },
    };
  });
  return {
    revisionId: 'rev-1',
    tabs: [
      { tabProperties: { tabId: 't.other' }, documentTab: {} },
      { tabProperties: { tabId: config.tabId }, documentTab: { body: { content }, namedRanges } },
    ],
  };
}

test('uses the Eastern completion date rather than the due or UTC date', () => {
  assert.equal(completion.date, 'December 2, 2026');
  assert.equal(parseCompletion({ ...event, event_name: 'item:updated' }, config.projectId), null);
  const recurring = { ...event, event_name: 'item:updated', event_data_extra: { update_intent: 'item_completed' } };
  assert.equal(parseCompletion(recurring, config.projectId).date, 'December 2, 2026');
});

test('inserts below an existing heading and preserves intentions', () => {
  const doc = documentFixture(['December 2, 2026', 'Intentions', 'Test the sale loop']);
  const result = planUpdate(doc, config.tabId, completion, 'delivery-1');
  const insertion = result.requests[0].insertText;
  assert.deepEqual(insertion, { location: { index: 18, tabId: config.tabId },
    text: 'Completed from Todoist\nDraw tiger 🐯\n' });
  assert.deepEqual(result.writeControl, { requiredRevisionId: 'rev-1' });
  const marker = result.requests.at(-1).createNamedRange;
  assert.equal(marker.range.endIndex - marker.range.startIndex, completion.title.length);
  assert.equal(planUpdate(documentFixture([''], { [marker.name]: {} }), config.tabId,
    completion, 'delivery-1'), null);
});

test('adds a second completion before existing notes', () => {
  const doc = documentFixture(['December 2, 2026', 'Completed from Todoist', 'Previous task', 'Notes']);
  const result = planUpdate(doc, config.tabId, completion, 'delivery-2');
  assert.equal(result.requests[0].insertText.text, 'Draw tiger 🐯\n');
  assert.equal(result.requests[0].insertText.location.index, 55);
});

test('positions delayed completions between newer and older date sections', () => {
  const doc = documentFixture(['December 3, 2026', 'Notes', '', 'December 1, 2026', 'Previous task']);
  const result = planUpdate(doc, config.tabId, completion, 'delivery-3');
  assert.equal(result.requests[0].insertText.location.index, 25);
  assert.equal(result.requests[0].insertText.text,
    'December 2, 2026\nCompleted from Todoist\nDraw tiger 🐯\n\n');
});

test('inserts after a date that occupies the last paragraph', () => {
  const doc = documentFixture(['December 2, 2026']);
  const result = planUpdate(doc, config.tabId, completion, 'delivery-4');
  assert.equal(result.requests[0].insertText.location.index, 17);
  assert.equal(result.requests[0].insertText.text, '\nCompleted from Todoist\nDraw tiger 🐯\n');
});

test('verifies signature, filters projects, and retries revision conflicts', async t => {
  let reads = 0;
  let writes = 0;
  let namedRanges = {};
  const docs = {
    async read() { reads++; return documentFixture([''], namedRanges); },
    async write(update) {
      writes++;
      if (writes === 1) throw Object.assign(new Error('Stale document'), { staleRevision: true });
      namedRanges = { [update.requests.at(-1).createNamedRange.name]: {} };
    },
  };
  const server = webhookServer(config, docs);
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/todoist/webhook';
  async function send(payload, secret = config.signingSecret) {
    const body = JSON.stringify(payload);
    const signature = createHmac('sha256', secret).update(body).digest('base64');
    return fetch(endpoint, { method: 'POST', headers: { 'x-todoist-hmac-sha256': signature,
      'x-todoist-delivery-id': 'delivery-5' }, body });
  }
  assert.equal((await send(event, 'incorrect')).status, 401);
  assert.equal(await (await send({ ...event, event_data: { project_id: 'unrelated' } })).text(), 'Skipped');
  assert.equal(reads, 0);
  assert.equal(await (await send(event)).text(), 'Imported');
  assert.equal(reads, 2);
  assert.equal(await (await send(event)).text(), 'Already imported');
  assert.equal(writes, 2);
});
