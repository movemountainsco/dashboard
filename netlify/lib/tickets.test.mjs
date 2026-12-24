import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { BlobsServer } from '@netlify/blobs/server';
import { setEnvironmentContext } from '@netlify/blobs';

import ticketsHandler from '../functions/tickets.mjs';
import { summarise } from './tickets.mjs';

const MANAGER = 'manager@example.com';

const users = {
  manager: [MANAGER, ['management']],
  planner: ['planner@example.com', ['planning']],
  photo: ['photo.lead@example.com', ['photo']],
  video: ['video.lead@example.com', ['video']],
};

function as(who) {
  const [email, roles] = users[who];
  return { clientContext: { user: { email, user_metadata: { full_name: email }, app_metadata: { roles } } } };
}

function post(who, body) {
  return ticketsHandler(new Request('http://dashboard.test/api/tickets', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), as(who));
}

async function createPhotoTicket(subject) {
  const res = await post('photo', { client: 'Taylor Higgins', subject, origin_department: 'photo' });
  assert.equal(res.status, 201);
  return (await res.json()).ticket;
}

async function readTicket(id) {
  const res = await ticketsHandler(new Request(`http://dashboard.test/api/tickets?id=${id}`), as('manager'));
  return (await res.json()).ticket;
}

const escalate = (id) => post('manager', {
  id, changes: { escalation_level: 'management' }, note: 'Raising this to management.',
});

function assertWithManagement(ticket) {
  assert.equal(ticket.escalation_level, 'management');
  assert.equal(ticket.escalated_by, MANAGER);
  assert.ok(ticket.updates.some((u) => u.type === 'escalated' && u.to === 'management'));
  assert.equal(summarise([ticket]).escalated_to_management, 1);
}

/*
 * Pauses the first ticket write that is still below management until
 * `release` is called, so a write built from a pre-escalation read can be
 * made to land after the escalation.
 */
const realFetch = globalThis.fetch;
let pauseWrite = null;

globalThis.fetch = async (input, init = {}) => {
  if (pauseWrite && init.method?.toUpperCase() === 'PUT' && typeof init.body === 'string') {
    const body = JSON.parse(init.body);
    if (body?.id && body.escalation_level !== 'management') await pauseWrite();
  }
  return realFetch(input, init);
};

async function writeAfterEscalation(id, update) {
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  const paused = new Promise((resolve) => {
    pauseWrite = () => { pauseWrite = null; resolve(); return released; };
  });

  const pending = update();
  await Promise.race([
    paused,
    pending.then(() => assert.fail('the update was saved before the escalation started')),
  ]);
  assert.equal((await escalate(id)).status, 200);
  release();
  return pending;
}

let server;
let directory;

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'ticket-blobs-'));
  server = new BlobsServer({ directory, token: 'test-token', logger() {} });
  const { address } = await server.start();
  setEnvironmentContext({ siteID: 'tickets-test', token: 'test-token', edgeURL: address, uncachedEdgeURL: address });
});

after(async () => {
  globalThis.fetch = realFetch;
  await server?.stop();
  await rm(directory, { recursive: true, force: true });
});

describe('ticket updates', { concurrency: 1 }, () => {
  it('keeps a management escalation when planning adds a note', async () => {
    const ticket = await createPhotoTicket('Note after escalation');
    assert.equal((await escalate(ticket.id)).status, 200);
    assert.equal((await post('planner', { id: ticket.id, note: 'Called the client.' })).status, 200);

    const stored = await readTicket(ticket.id);
    assertWithManagement(stored);
    assert.ok(stored.updates.some((u) => u.type === 'note' && u.note === 'Called the client.'));
  });

  it('only lets management lower a management escalation', async () => {
    const ticket = await createPhotoTicket('Direct de-escalation');
    assert.equal((await escalate(ticket.id)).status, 200);

    const res = await post('planner', { id: ticket.id, changes: { escalation_level: 'department' } });
    assert.equal(res.status, 403);
    assertWithManagement(await readTicket(ticket.id));
  });

  it('rejects writes from a department that neither raised the ticket nor is planning', async () => {
    const ticket = await createPhotoTicket('Unrelated department');
    const res = await post('video', { id: ticket.id, note: 'Wrong ticket.' });
    assert.equal(res.status, 403);
    assert.ok(!(await readTicket(ticket.id)).updates.some((u) => u.note === 'Wrong ticket.'));
  });

  it('returns 404 for an unknown ticket', async () => {
    assert.equal((await post('planner', { id: 'TKT-9999', note: 'Hello?' })).status, 404);
  });

  for (const who of ['planner', 'photo']) {
    it(`keeps an escalation that lands while a ${who} note is being saved`, async () => {
      const ticket = await createPhotoTicket(`Concurrent ${who} note`);
      const res = await writeAfterEscalation(ticket.id, () => post(who, { id: ticket.id, note: `${who} note.` }));
      assert.equal(res.status, 200);

      const stored = await readTicket(ticket.id);
      assertWithManagement(stored);
      assert.ok(stored.updates.some((u) => u.type === 'note' && u.note === `${who} note.`));
    });
  }

  it('re-checks de-escalation against an escalation that lands mid-update', async () => {
    const ticket = await createPhotoTicket('Concurrent level change');
    const res = await writeAfterEscalation(ticket.id, () => post('planner', {
      id: ticket.id, changes: { escalation_level: 'department' },
    }));
    assert.equal(res.status, 403);
    assertWithManagement(await readTicket(ticket.id));
  });
});
