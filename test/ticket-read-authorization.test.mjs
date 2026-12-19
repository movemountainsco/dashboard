/**
 * Client ticket reads must follow the same authorization rule as the rest of
 * the dashboard: a signed-in Identity user with no recognized department role
 * (and no management role) is not allowed to read the ticket pool.
 *
 * These tests call the deployed function with the Identity user object Netlify
 * places on context.clientContext after it verifies a session, and they store
 * tickets through the real blobs client. They fail while a roleless session
 * can still read ticket contents or while that read writes the store.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

import { setEnvironmentContext } from '@netlify/blobs';
import { BlobsServer } from '@netlify/blobs/server';

import handler from '../netlify/functions/tickets.mjs';
import { createTicket, ticketStore, updateTicket } from '../netlify/lib/tickets.mjs';

const CLIENT = 'Northwind Example Client';
const OTHER_CLIENT = 'Harbor Example Client';
const COMPLAINT = 'Complaint about a missing wedding gallery and a refund request';
const OTHER_COMPLAINT = 'Separate complaint filed from payroll about an invoice';
const AUDIT_NOTE = 'Internal note: discussed a partial refund with planning';

const SECRETS = [CLIENT, OTHER_CLIENT, COMPLAINT, OTHER_COMPLAINT, AUDIT_NOTE];

let server;
let directory;
let photoId;
let payrollId;

function identityContext({ email, roles, metadata = true }) {
  const user = { email, user_metadata: { full_name: 'Test User' } };
  if (metadata) user.app_metadata = { roles: roles ?? [] };
  return { clientContext: { user } };
}

async function callGet(context, search = '') {
  const response = await handler(
    new Request(`https://dashboard.example/api/tickets${search}`),
    context,
  );
  const text = await response.text();
  return { status: response.status, text };
}

function assertTicketContentsHidden(text) {
  const disclosed = SECRETS.filter((secret) => text.includes(secret));
  assert.deepEqual(disclosed, []);
}

function assertReadDidNotWrite(before, after) {
  assert.deepEqual(after, before);
}

async function rawTicket(id) {
  return ticketStore().get(`tickets/${id}.json`, { type: 'json' });
}

/** Put the photo ticket back before the auto-escalation threshold so a read
 * that persists escalation is visible even after an earlier request. */
async function rearmAgedTicket() {
  const ticket = await rawTicket(photoId);
  ticket.opened_at = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
  ticket.escalation_level = 'department';
  ticket.escalated_at = null;
  ticket.escalated_by = null;
  ticket.escalation_reason = null;
  ticket.updates = (ticket.updates || []).filter((entry) => entry.by !== 'system');
  await ticketStore().setJSON(`tickets/${photoId}.json`, ticket);
  return rawTicket(photoId);
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'mmc-tickets-'));
  server = new BlobsServer({
    directory,
    token: 'local-test-token',
  });
  const started = await server.start();
  const origin = started.address.startsWith('http')
    ? started.address
    : `http://127.0.0.1:${started.port}`;
  setEnvironmentContext({
    edgeURL: origin,
    uncachedEdgeURL: origin,
    siteID: 'test-site',
    token: 'local-test-token',
  });

  const author = { email: 'planner@movemountains.co', roles: ['planning'] };
  const photo = await createTicket({
    client: CLIENT,
    subject: 'Missing gallery for the Northwind wedding',
    description: COMPLAINT,
    origin_department: 'photo',
    priority: 'high',
    user: author,
  });
  await updateTicket({
    id: photo.id,
    changes: {},
    note: AUDIT_NOTE,
    user: author,
  });
  const payroll = await createTicket({
    client: OTHER_CLIENT,
    subject: 'Invoice question from payroll',
    description: OTHER_COMPLAINT,
    origin_department: 'payroll',
    priority: 'normal',
    user: author,
  });

  const aged = await rawTicket(photo.id);
  aged.opened_at = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
  await ticketStore().setJSON(`tickets/${photo.id}.json`, aged);

  photoId = photo.id;
  payrollId = payroll.id;
});

after(async () => {
  if (server) await server.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe('client ticket read authorization', { concurrency: false }, () => {

test('a signed-out request is rejected and returns no ticket contents', async () => {
  const { status, text } = await callGet({ clientContext: {} });
  assert.equal(status, 401);
  assertTicketContentsHidden(text);
});

test('a roleless company account cannot list the ticket pool', async () => {
  const beforePhoto = await rearmAgedTicket();
  const beforePayroll = await rawTicket(payrollId);
  const { text } = await callGet(
    identityContext({ email: 'invitee@movemountains.co', roles: [] }),
  );
  assertTicketContentsHidden(text);
  assertReadDidNotWrite(beforePhoto, await rawTicket(photoId));
  assertReadDidNotWrite(beforePayroll, await rawTicket(payrollId));
});

test('a roleless account with no role metadata cannot list the ticket pool', async () => {
  const beforePhoto = await rearmAgedTicket();
  const { text } = await callGet(
    identityContext({ email: 'visitor@example.com', metadata: false }),
  );
  assertTicketContentsHidden(text);
  assertReadDidNotWrite(beforePhoto, await rawTicket(photoId));
});

test('an unrecognized role cannot list or filter the ticket pool', async () => {
  const beforePhoto = await rearmAgedTicket();
  const { text } = await callGet(
    identityContext({ email: 'invitee@movemountains.co', roles: ['intern'] }),
    '?department=photo&openOnly=true',
  );
  assertTicketContentsHidden(text);
  assertReadDidNotWrite(beforePhoto, await rawTicket(photoId));
});

test('a roleless account cannot fetch one ticket or its audit trail by id', async () => {
  const beforePhoto = await rearmAgedTicket();
  const { text } = await callGet(
    identityContext({ email: 'invitee@movemountains.co', roles: [] }),
    `?id=${encodeURIComponent(photoId)}`,
  );
  assertTicketContentsHidden(text);
  assertReadDidNotWrite(beforePhoto, await rawTicket(photoId));
});

test('a roleless summary request does not disclose ticket contents or write the store', async () => {
  const beforePhoto = await rearmAgedTicket();
  const { text } = await callGet(
    identityContext({ email: 'visitor@example.com', roles: [] }),
    '?summary=true',
  );
  assertTicketContentsHidden(text);
  assertReadDidNotWrite(beforePhoto, await rawTicket(photoId));
});

test('a recognized department role can still read the shared ticket pool', async () => {
  const { status, text } = await callGet(
    identityContext({ email: 'payroll@movemountains.co', roles: ['payroll'] }),
  );
  assert.equal(status, 200);
  assert.equal(text.includes(CLIENT), true);
  assert.equal(text.includes(COMPLAINT), true);
  assert.equal(text.includes(OTHER_CLIENT), true);
  const byId = await callGet(
    identityContext({ email: 'payroll@movemountains.co', roles: ['payroll'] }),
    `?id=${encodeURIComponent(payrollId)}`,
  );
  assert.equal(byId.status, 200);
  assert.equal(byId.text.includes(OTHER_COMPLAINT), true);
  assert.equal(byId.text.includes(COMPLAINT), false);
});

});
