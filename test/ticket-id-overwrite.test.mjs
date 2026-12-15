/**
 * Security property: a signed-in department user who is not allowed to edit
 * another department's ticket must not be able to destroy that ticket by
 * creating one at the same time.
 *
 * Ticket ids are allocated by the real handler (POST /api/tickets →
 * createTicket). The handler talks to the real @netlify/blobs client.
 * That client sends one HTTP request per get/set (it does not lock across
 * calls). Strong consistency only selects the uncached origin; it does not
 * make a read-then-write atomic.
 *
 * This stand-in stores those requests. A single PUT is atomic, including
 * If-Match / If-None-Match, because that is the contract setJSON implements
 * for onlyIfMatch / onlyIfNew (modified:false on 412 or 409). Separate
 * requests are not atomic, so an allocate that reads the counter and then
 * writes it still collides. The dev blobs server's own put() checks the
 * condition and then writes in two steps; this stand-in does not, so a
 * conditional write is a real fix here.
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Worker } from 'node:worker_threads';

process.env.NODE_ENV = 'test';

const TOKEN = 'blob-test-token';
const SITE_ID = 'ticket-test-site';

const objects = new Map();
const tails = new Map();
const failKeys = new Set();

function etagFor(buf) {
  return `"${createHash('md5').update(buf).digest('hex')}"`;
}

function exclusive(key, fn) {
  const prev = tails.get(key) ?? Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  tails.set(key, prev.then(() => gate, () => gate));
  return prev.then(async () => {
    try {
      return await fn();
    } finally {
      release();
    }
  });
}

function resetStore() {
  objects.clear();
  tails.clear();
  failKeys.clear();
}

function requestKey(url) {
  const parts = url.pathname.split('/').filter(Boolean).map((part) => decodeURIComponent(part));
  return parts.slice(2).join('/');
}

const server = createServer(async (req, res) => {
  const auth = req.headers.authorization || '';
  if (auth !== `Bearer ${TOKEN}`) {
    res.writeHead(403);
    res.end();
    return;
  }

  const url = new URL(req.url, 'http://127.0.0.1');
  const parts = url.pathname.split('/').filter(Boolean);
  const key = requestKey(url);
  const method = (req.method || 'GET').toLowerCase();

  if ((method === 'get' || method === 'head') && parts.length <= 2) {
    const prefix = url.searchParams.get('prefix') ?? '';
    const blobs = [];
    for (const [storedKey, buf] of objects) {
      if (storedKey.startsWith(prefix)) {
        blobs.push({ key: storedKey, etag: etagFor(buf) });
      }
    }
    blobs.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ blobs, directories: [] }));
    return;
  }

  if (failKeys.has(key)) {
    res.writeHead(500);
    res.end();
    return;
  }

  if (method === 'get' || method === 'head') {
    await exclusive(key, async () => {
      const buf = objects.get(key);
      if (!buf) {
        res.writeHead(404);
        res.end();
        return;
      }
      const etag = etagFor(buf);
      const headers = { etag, 'content-type': 'application/json' };
      if (method === 'head') {
        res.writeHead(200, headers);
        res.end();
        return;
      }
      res.writeHead(200, headers);
      res.end(buf);
    });
    return;
  }

  if (method === 'put') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    await exclusive(key, async () => {
      const existing = objects.get(key);
      const ifMatch = req.headers['if-match'];
      const ifNone = req.headers['if-none-match'];
      if (ifNone === '*' && existing) {
        res.writeHead(412);
        res.end();
        return;
      }
      if (ifMatch && !existing) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (ifMatch && ifMatch !== etagFor(existing)) {
        res.writeHead(412);
        res.end();
        return;
      }
      objects.set(key, body);
      res.writeHead(200, { etag: etagFor(body) });
      res.end();
    });
    return;
  }

  res.writeHead(405);
  res.end();
});

let handler;

function identity(email, role) {
  return {
    email,
    app_metadata: { roles: [role] },
    user_metadata: { full_name: email },
  };
}

const photoUser = identity('photo.user@example.com', 'photo');
const gearUser = identity('gear.user@example.com', 'gear');

async function call(user, method, path, body) {
  const res = await handler(new Request(`https://dashboard.example${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  }), { clientContext: { user } });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed };
}

function complaintOf(ticket) {
  const opened = (ticket?.updates || []).find((entry) => entry.type === 'opened');
  return {
    client: ticket?.client ?? null,
    subject: ticket?.subject ?? null,
    description: ticket?.description ?? null,
    origin_department: ticket?.origin_department ?? null,
    opened_by: ticket?.opened_by ?? null,
    audit_by: opened?.by ?? null,
  };
}

function submittedComplaint(user, body) {
  return {
    client: body.client,
    subject: body.subject,
    description: body.description,
    origin_department: body.origin_department,
    opened_by: user.email,
    audit_by: user.email,
  };
}

async function listComplaints(user) {
  const listed = await call(user, 'GET', '/api/tickets');
  assert.equal(listed.status, 200);
  return listed.body.tickets.map(complaintOf);
}

function countMatches(complaints, expected) {
  return complaints.filter((item) => JSON.stringify(item) === JSON.stringify(expected)).length;
}

function runJobs(jobs) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./ticket-create-worker.mjs', import.meta.url), {
      workerData: { jobs },
    });
    let settled = false;
    worker.on('message', (message) => {
      settled = true;
      resolve(message);
    });
    worker.on('error', reject);
    worker.on('exit', (code) => {
      if (!settled && code !== 0) reject(new Error(`ticket worker exited ${code}`));
    });
  });
}

describe('ticket create id allocation', { concurrency: 1 }, () => {
  before(async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    const origin = `http://127.0.0.1:${port}`;
    const { setEnvironmentContext } = await import('@netlify/blobs');
    setEnvironmentContext({
      siteID: SITE_ID,
      token: TOKEN,
      edgeURL: origin,
      uncachedEdgeURL: origin,
    });
    ({ default: handler } = await import('../netlify/functions/tickets.mjs'));
  });

  after(async () => {
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  test('a photo user cannot edit a gear ticket through the update path', async () => {
    resetStore();
    const created = await call(gearUser, 'POST', '/api/tickets', {
      client: 'North Family',
      subject: 'Gear case cracked on the North wedding',
      description: 'Pelican case cracked; lens may be out of alignment.',
      origin_department: 'gear',
      priority: 'high',
    });
    assert.equal(created.status, 201);
    const id = created.body.ticket.id;

    const forbiddenCreate = await call(photoUser, 'POST', '/api/tickets', {
      client: 'Someone Else',
      subject: 'Photo user filing as gear',
      description: 'This origin is not theirs.',
      origin_department: 'gear',
    });
    assert.equal(forbiddenCreate.status, 403);

    const forbiddenUpdate = await call(photoUser, 'POST', '/api/tickets', {
      id,
      note: 'Photo user closing a gear ticket',
      changes: { status: 'closed' },
    });
    assert.equal(forbiddenUpdate.status, 403);

    const stored = await call(gearUser, 'GET', `/api/tickets?id=${encodeURIComponent(id)}`);
    assert.equal(stored.status, 200);
    assert.deepEqual(complaintOf(stored.body.ticket), {
      client: 'North Family',
      subject: 'Gear case cracked on the North wedding',
      description: 'Pelican case cracked; lens may be out of alignment.',
      origin_department: 'gear',
      opened_by: gearUser.email,
      audit_by: gearUser.email,
    });
    assert.equal(stored.body.ticket.status, 'open');
    assert.equal(
      (stored.body.ticket.updates || []).some((entry) => entry.by === photoUser.email),
      false,
    );
  });

  test('parallel creates do not replace another department ticket', async () => {
    resetStore();
    const photoJobs = [];
    const gearJobs = [];
    for (let i = 0; i < 8; i += 1) {
      photoJobs.push({
        user: photoUser,
        body: {
          client: `Photo client ${i}`,
          subject: `Photo complaint ${i}`,
          description: `Photo description ${i}`,
          origin_department: 'photo',
          priority: 'normal',
        },
      });
      gearJobs.push({
        user: gearUser,
        body: {
          client: `Gear client ${i}`,
          subject: `Gear complaint ${i}`,
          description: `Gear description ${i}`,
          origin_department: 'gear',
          priority: 'urgent',
        },
      });
    }

    const [photoResults, gearResults] = await Promise.all([
      runJobs(photoJobs),
      runJobs(gearJobs),
    ]);
    const results = [...photoResults, ...gearResults];
    const jobs = [...photoJobs, ...gearJobs];

    const stored = await listComplaints(gearUser);
    for (const job of jobs) {
      const expected = submittedComplaint(job.user, job.body);
      assert.equal(
        countMatches(stored, expected),
        1,
        `expected one stored complaint for ${expected.subject}; stored: ${stored.map((item) => item.subject).join(', ') || '(none)'}`,
      );
    }

    for (const result of results) {
      if (result.status < 200 || result.status >= 300) continue;
      const id = result.body?.ticket?.id;
      assert.ok(id, 'a successful create did not return a ticket id');
      const fetched = await call(gearUser, 'GET', `/api/tickets?id=${encodeURIComponent(id)}`);
      assert.equal(fetched.status, 200);
      assert.deepEqual(
        complaintOf(fetched.body.ticket),
        complaintOf(result.body.ticket),
        `ticket ${id} no longer holds the complaint that was created`,
      );
    }

    const gearTickets = (await call(gearUser, 'GET', '/api/tickets?department=gear')).body.tickets;
    assert.equal(gearTickets.length, gearJobs.length);
    for (const ticket of gearTickets) {
      const update = await call(photoUser, 'POST', '/api/tickets', {
        id: ticket.id,
        note: 'Photo user rewriting a gear complaint',
        changes: { status: 'closed' },
      });
      assert.equal(update.status, 403);
      const again = await call(gearUser, 'GET', `/api/tickets?id=${encodeURIComponent(ticket.id)}`);
      assert.equal(again.body.ticket.subject, ticket.subject);
      assert.equal(again.body.ticket.description, ticket.description);
      assert.equal(again.body.ticket.client, ticket.client);
      assert.equal(again.body.ticket.status, 'open');
      assert.equal(again.body.ticket.origin_department, 'gear');
    }
  });

  test('a failed counter allocation does not publish two complaints under one id', { timeout: 8000 }, async () => {
    resetStore();
    failKeys.add('_counter');
    const fixedNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    const jobs = [
      {
        user: photoUser,
        body: {
          client: 'Adler',
          subject: 'Missing family formals',
          description: 'Client says the family portraits were never delivered.',
          origin_department: 'photo',
        },
      },
      {
        user: gearUser,
        body: {
          client: 'Brooks',
          subject: 'Backup drive never shipped',
          description: 'The wedding drive is not in the return log.',
          origin_department: 'gear',
        },
      },
    ];
    try {
      await Promise.all(jobs.map(async (job) => call(job.user, 'POST', '/api/tickets', job.body)));
    } finally {
      Date.now = fixedNow;
      failKeys.delete('_counter');
    }

    const stored = await listComplaints(photoUser);
    for (const job of jobs) {
      const expected = submittedComplaint(job.user, job.body);
      assert.equal(
        countMatches(stored, expected),
        1,
        `counter failure dropped or merged ${expected.subject}; stored: ${stored.map((item) => item.subject).join(', ') || '(none)'}`,
      );
    }
  });
});
