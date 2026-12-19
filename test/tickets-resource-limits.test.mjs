/**
 * Security properties for the shared client-ticket pool.
 *
 * A department account may open a ticket. It must not be able to make
 * GET /api/tickets read every stored ticket for management and other
 * departments, and it must not be able to store an unbounded subject or
 * description. These assertions fail while that behavior is present.
 *
 * The handlers talk to Netlify Blobs through the real @netlify/blobs client
 * (signed URL, then the blob body). The local server below implements that
 * HTTP contract, including list prefixes. @netlify/blobs/server in the
 * installed package folds `?prefix=` into the store name and returns no rows,
 * so it cannot stand in for list.
 *
 * Run from the repository root:
 *   node --test test/tickets-resource-limits.test.mjs
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { setEnvironmentContext } from '@netlify/blobs';

import ticketsHandler from '../netlify/functions/tickets.mjs';
import { getStore } from '@netlify/blobs';

const SITE_ID = 'tickets-resource-limits';
const TOKEN = 'local-blobs-token';
const SIGNED_URL_ACCEPT = 'application/json;type=signed-url';
// Enough successful creates that a later list which reads every ticket body
// is the unbounded scan. Not a prescribed quota: a per-user cap that stops
// the flood, or a list that does not read every body, both satisfy it.
const FLOOD = 40;
// Larger than a ticket field. A length cap at any ordinary text size rejects
// it; the exact maximum is not asserted.
const OVERSIZED = 250_000;

let server;
let stores;
let ops;

function identity(email, roles) {
  return {
    clientContext: {
      user: {
        email,
        app_metadata: { roles },
        user_metadata: { full_name: email },
      },
    },
  };
}

const photo = identity('photo@example.test', ['photo']);
const gear = identity('gear@example.test', ['gear']);
const management = identity('management@example.test', ['management']);

function postTickets(body) {
  return new Request('https://dashboard.test/api/tickets', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function listRequest(search = '') {
  return new Request(`https://dashboard.test/api/tickets${search}`);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function send(res, status, body, headers = {}) {
  const payload = body == null ? null : Buffer.from(body);
  res.writeHead(status, {
    ...(payload ? { 'content-length': String(payload.length) } : {}),
    ...headers,
  });
  res.end(payload);
}

/**
 * HTTP stand-in for the API access path in @netlify/blobs 11.1.15:
 * list and missing-key reads hit `/api/v1/blobs/...` directly; a get or put
 * of one key first requests a signed URL, then reads or writes that URL.
 */
function startBlobServer() {
  stores = new Map();
  ops = [];

  function storeBucket(storeName) {
    let found = stores.get(storeName);
    if (!found) {
      found = new Map();
      stores.set(storeName, found);
    }
    return found;
  }

  const httpServer = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const parts = url.pathname.split('/').filter(Boolean).map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });

    const authed = (req.headers.authorization || '') === `Bearer ${TOKEN}`;
    const wantsSignedUrl = (req.headers.accept || '') === SIGNED_URL_ACCEPT;

    if (parts[0] === 'api' && parts[1] === 'v1' && parts[2] === 'blobs') {
      if (!authed) {
        send(res, 401, '');
        return;
      }
      const siteID = parts[3];
      const storeName = parts[4];
      const key = parts.slice(5).join('/');
      if (!siteID || !storeName) {
        send(res, 400, '');
        return;
      }

      if (!key && req.method === 'GET') {
        const prefix = url.searchParams.get('prefix') ?? '';
        const blobs = [...storeBucket(storeName).keys()]
          .filter((blobKey) => blobKey.startsWith(prefix))
          .sort()
          .map((blobKey) => ({ key: blobKey, etag: '"1"' }));
        ops.push({ type: 'list', storeName, prefix, count: blobs.length });
        send(res, 200, JSON.stringify({ blobs, directories: [] }), {
          'content-type': 'application/json',
        });
        return;
      }

      if (key && wantsSignedUrl && (req.method === 'GET' || req.method === 'PUT')) {
        const signed = new URL(`http://127.0.0.1:${httpServer.address().port}/signed`);
        signed.pathname += `/${encodeURIComponent(siteID)}/${encodeURIComponent(storeName)}`;
        for (const segment of key.split('/')) signed.pathname += `/${encodeURIComponent(segment)}`;
        send(res, 200, JSON.stringify({ url: signed.toString() }), {
          'content-type': 'application/json',
        });
        return;
      }

      send(res, 405, '');
      return;
    }

    if (parts[0] === 'signed') {
      const storeName = parts[2];
      const key = parts.slice(3).join('/');
      if (!storeName || !key) {
        send(res, 400, '');
        return;
      }
      const data = storeBucket(storeName);
      if (req.method === 'GET') {
        ops.push({ type: 'get', storeName, key });
        if (!data.has(key)) {
          send(res, 404, '');
          return;
        }
        send(res, 200, data.get(key), { etag: '"1"' });
        return;
      }
      if (req.method === 'PUT') {
        const body = await readBody(req);
        data.set(key, body);
        ops.push({ type: 'set', storeName, key, bytes: body.length });
        send(res, 200, '', { etag: '"1"' });
        return;
      }
      send(res, 405, '');
      return;
    }

    send(res, 404, '');
  });

  return new Promise((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => {
      const { port } = httpServer.address();
      resolve({
        server: httpServer,
        apiURL: `http://127.0.0.1:${port}`,
      });
    });
  });
}

async function ticketBlobKeys() {
  const store = getStore({ name: 'tickets', consistency: 'strong' });
  const { blobs } = await store.list({ prefix: 'tickets/' });
  return blobs.map((blob) => blob.key).sort();
}

function ticketBodyReads(events) {
  return events.filter((op) => (
    op.type === 'get'
    && op.key.startsWith('tickets/')
    && op.key.endsWith('.json')
  )).length;
}

describe('client ticket resource limits', { concurrency: 1 }, () => {
  beforeEach(async () => {
    const started = await startBlobServer();
    server = started.server;
    setEnvironmentContext({
      apiURL: started.apiURL,
      siteID: SITE_ID,
      token: TOKEN,
    });
  });

  afterEach(async () => {
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  test('a department user can open one client ticket that other departments can list', async () => {
    const created = await ticketsHandler(
      postTickets({
        subject: 'Gallery delivery is late',
        description: 'The couple is waiting on the wedding gallery.',
        origin_department: 'photo',
      }),
      photo,
    );
    assert.equal(created.status, 201);
    const createdBody = await created.json();
    assert.equal(createdBody.ticket.origin_department, 'photo');

    const listed = await ticketsHandler(listRequest(), management);
    assert.equal(listed.status, 200);
    const listedBody = await listed.json();
    assert.ok(listedBody.tickets.some((ticket) => ticket.id === createdBody.ticket.id));
  });

  test('one department user cannot force the shared ticket list to read every ticket', async () => {
    const first = await ticketsHandler(
      postTickets({
        subject: 'Initial photo ticket',
        origin_department: 'photo',
      }),
      photo,
    );
    assert.equal(first.status, 201, 'a normal ticket must still be accepted');

    let refused = false;
    for (let n = 0; n < FLOOD; n += 1) {
      const before = await ticketBlobKeys();
      const response = await ticketsHandler(
        postTickets({
          subject: `Extra photo ticket ${n}`,
          description: 'Short note',
          origin_department: 'photo',
        }),
        photo,
      );
      const after = await ticketBlobKeys();

      if (response.status !== 201) {
        assert.ok(
          response.status >= 400 && response.status < 500,
          `a refused create must be a client error, got ${response.status}`,
        );
        assert.deepEqual(
          after,
          before,
          'refusing a create must not leave a new ticket blob behind',
        );
        refused = true;
        break;
      }

      assert.equal(after.length, before.length + 1);
    }

    const stored = await ticketBlobKeys();
    const flooded = !refused && stored.length > FLOOD;

    async function readsFor(request, user) {
      const mark = ops.length;
      const response = await ticketsHandler(request, user);
      assert.equal(response.status, 200);
      await response.json();
      return ticketBodyReads(ops.slice(mark));
    }

    const managementReads = await readsFor(listRequest(), management);
    const gearReads = await readsFor(listRequest('?department=gear'), gear);

    assert.ok(
      !flooded || managementReads < stored.length,
      `photo stored ${stored.length} tickets and management GET /api/tickets read ${managementReads} ticket bodies`,
    );
    assert.ok(
      !flooded || gearReads < stored.length,
      `photo stored ${stored.length} tickets and gear GET /api/tickets?department=gear read ${gearReads} ticket bodies`,
    );

    if (!flooded) {
      assert.ok(refused, 'the flood was not stored, so further creates must have been refused');
    }
  });

  test('an oversized subject or description is not stored', async () => {
    const oversized = 'x'.repeat(OVERSIZED);

    for (const body of [
      { subject: oversized, origin_department: 'photo' },
      {
        subject: 'Normal subject',
        description: oversized,
        origin_department: 'photo',
      },
    ]) {
      const before = await ticketBlobKeys();
      const mark = ops.length;
      const response = await ticketsHandler(postTickets(body), photo);
      const after = await ticketBlobKeys();
      const writes = ops.slice(mark).filter((op) => op.type === 'set');
      const ticketWrites = writes.filter((op) => op.key.startsWith('tickets/'));

      if (response.status !== 201) {
        assert.ok(
          response.status >= 400 && response.status < 500,
          `oversized ticket field returned ${response.status}`,
        );
        assert.equal(
          writes.length,
          0,
          'refusing an oversized ticket must not write a blob first',
        );
        assert.deepEqual(after, before);
        continue;
      }

      assert.ok(
        ticketWrites.length === 1 && ticketWrites[0].bytes < OVERSIZED,
        'the oversized subject or description was stored in full',
      );
      const saved = await getStore({ name: 'tickets', consistency: 'strong' })
        .get(ticketWrites[0].key, { type: 'json' });
      assert.ok(String(saved?.subject ?? '').length < OVERSIZED);
      assert.ok(String(saved?.description ?? '').length < OVERSIZED);
    }
  });
});
