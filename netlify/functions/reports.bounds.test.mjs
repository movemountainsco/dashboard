/**
 * Security properties for POST/GET /api/reports.
 *
 * A signed-in department user must not be able to pin arbitrarily large
 * schema values into the site blob store, or to create period keys that are
 * not real filing windows, and a later history read by that department or by
 * management must stay a single buffered function response.
 *
 * The blob client is the stand-in below. @netlify/blobs@11.1.15 (the version
 * package.json allows via ^11.0.1) does not bound values: setJSON
 * JSON.stringifys and PUTs (dist/main.js setJSON), get with type "json"
 * returns the parsed body, and list() without paginate concatenates every
 * page. Deployed functions receive siteID, token, and an uncached edge URL,
 * so the strong-consistency read this app requests returns that body instead
 * of throwing. The stand-in performs those same steps in memory and keeps
 * one namespace per store name, which is how getStore isolates
 * mmc-reports, tickets, and insights on one site.
 */

import assert from 'node:assert/strict';
import { mock, test, beforeEach } from 'node:test';

// Netlify's default synchronous function response is buffered and capped at 6 MB.
const BUFFERED_PAYLOAD_LIMIT = 6 * 1024 * 1024;
const OVERSIZED = 200_000;

const site = {
  stores: new Map(),
  gets: [],
  sets: [],
};

function validateKey(key) {
  if (key === '') throw new Error('Blob key must not be empty.');
  if (key.startsWith('/') || key.startsWith('%2F')) {
    throw new Error('Blob key must not start with forward slash (/).');
  }
  if (new TextEncoder().encode(key).length > 600) {
    throw new Error('Blob key must be a sequence of Unicode characters whose UTF-8 encoding is at most 600 bytes long.');
  }
}

function getStore(input) {
  const name = typeof input === 'string' ? input : input?.name;
  if (!name) throw new Error('The `getStore` method requires the name of the store.');
  if (!site.stores.has(name)) site.stores.set(name, new Map());
  const objects = site.stores.get(name);
  return {
    async setJSON(key, data) {
      validateKey(key);
      const payload = JSON.stringify(data);
      objects.set(key, payload);
      site.sets.push({ store: name, key, bytes: Buffer.byteLength(payload) });
      return { etag: 'etag', modified: true };
    },
    async get(key, options = {}) {
      validateKey(key);
      site.gets.push({ store: name, key });
      const payload = objects.get(key);
      if (payload == null) return null;
      const type = options.type;
      if (type === undefined || type === 'text') return payload;
      if (type === 'json') return JSON.parse(payload);
      throw new Error(`Invalid 'type' property: ${type}.`);
    },
    async list(options = {}) {
      const prefix = options.prefix ?? '';
      const blobs = [];
      for (const key of objects.keys()) {
        if (prefix && !key.startsWith(prefix)) continue;
        blobs.push({ etag: 'etag', key });
      }
      return { blobs, directories: [] };
    },
  };
}

mock.module('@netlify/blobs', {
  namedExports: { getStore },
});

const { default: reports } = await import('./reports.mjs');
const { currentDuePeriod, shiftWeekKey } = await import('../lib/periods.mjs');

function asUser(roles, email = 'pat@example.com') {
  return {
    clientContext: {
      user: {
        email,
        user_metadata: { full_name: 'Pat Example' },
        app_metadata: { roles },
      },
    },
  };
}

const payrollUser = asUser(['payroll'], 'payroll@example.com');
const marketingUser = asUser(['marketing'], 'marketing@example.com');
const managementUser = asUser(['management'], 'mgmt@example.com');

function postReport(body) {
  return new Request('https://dashboard.test/api/reports', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function getHistory(department) {
  return new Request(`https://dashboard.test/api/reports?department=${encodeURIComponent(department)}`);
}

function payrollData(overrides = {}) {
  return {
    w2_salary: 10,
    w2_hourly: 10,
    shooters: 10,
    editors: 10,
    vas: 10,
    notes: 'filed',
    ...overrides,
  };
}

function oversized(marker) {
  return `${'x'.repeat(OVERSIZED)}${marker}`;
}

function storeEntries(storeName = 'mmc-reports') {
  const objects = site.stores.get(storeName);
  if (!objects) return [];
  return [...objects.entries()];
}

function recentWeekKeys(count) {
  const keys = [];
  let key = currentDuePeriod('weekly');
  for (let i = 0; i < count; i += 1) {
    keys.push(key);
    key = shiftWeekKey(key, -1);
  }
  return keys;
}

beforeEach(() => {
  site.stores.clear();
  site.gets.length = 0;
  site.sets.length = 0;
});

test('a department user can still file the current due period', async () => {
  const period = currentDuePeriod('weekly');
  const res = await reports(postReport({
    department: 'payroll',
    period,
    data: payrollData({ notes: 'normal week' }),
  }), payrollUser);

  assert.equal(res.status, 200);
  const history = await reports(getHistory('payroll'), payrollUser);
  assert.equal(history.status, 200);
  const body = await history.json();
  assert.ok(body.reports.some((report) => report.period === period && report.data.notes === 'normal week'));
});

test('callers who cannot write the department do not persist a report', async () => {
  const period = currentDuePeriod('weekly');
  const anonymous = await reports(postReport({
    department: 'payroll',
    period,
    data: payrollData(),
  }), {});
  const otherDept = await reports(postReport({
    department: 'payroll',
    period,
    data: payrollData(),
  }), marketingUser);

  assert.equal(anonymous.status, 401);
  assert.equal(otherDept.status, 403);
  assert.equal(storeEntries().length, 0);
});

test('oversized schema fields are not retained or returned', async () => {
  const period = currentDuePeriod('weekly');
  const notes = oversized('NOTES-TAIL');
  const salary = oversized('SALARY-TAIL');
  const month = currentDuePeriod('monthly');
  const strategy = oversized('STRATEGY-TAIL');

  await reports(postReport({
    department: 'payroll',
    period,
    data: payrollData({ notes, w2_salary: salary }),
  }), payrollUser);
  await reports(postReport({
    department: 'marketing',
    period: month,
    data: { strategy, facebook_spend: 25 },
  }), marketingUser);

  const retained = storeEntries().map(([, payload]) => payload).join('\n');
  assert.equal(retained.includes('NOTES-TAIL'), false);
  assert.equal(retained.includes('SALARY-TAIL'), false);
  assert.equal(retained.includes('STRATEGY-TAIL'), false);

  for (const [department, user] of [['payroll', payrollUser], ['payroll', managementUser], ['marketing', marketingUser], ['marketing', managementUser]]) {
    const history = await reports(getHistory(department), user);
    const raw = await history.text();
    assert.equal(raw.includes('NOTES-TAIL'), false, department);
    assert.equal(raw.includes('SALARY-TAIL'), false, department);
    assert.equal(raw.includes('STRATEGY-TAIL'), false, department);
  }
});

test('period keys outside a filing window are not retained', async () => {
  const weekly = ['9999-W01', '0001-W52', '1900-W01', '2200-W01', '2026-W00', '2026-W99'];
  const monthly = ['9999-06', '1800-01', '2026-00', '2026-13', '2026-99'];

  for (const period of weekly) {
    await reports(postReport({
      department: 'payroll',
      period,
      data: payrollData({ notes: 'window' }),
    }), payrollUser);
  }
  for (const period of monthly) {
    await reports(postReport({
      department: 'marketing',
      period,
      data: { strategy: 'window', facebook_spend: 1 },
    }), marketingUser);
  }

  const keys = storeEntries().map(([key]) => key);
  for (const period of weekly) assert.equal(keys.includes(`payroll/${period}`), false, period);
  for (const period of monthly) assert.equal(keys.includes(`marketing/${period}`), false, period);
});

test('a department flood cannot make history exceed a buffered function response', async () => {
  const marker = 'FLOOD-TAIL';
  const notes = oversized(marker);
  const periods = recentWeekKeys(40);

  for (const period of periods) {
    const res = await reports(postReport({
      department: 'payroll',
      period,
      data: payrollData({ notes }),
    }), payrollUser);
    assert.ok(res.status < 500, `write failed closed with ${res.status}`);
  }

  const histories = [];
  for (const [label, user] of [['department', payrollUser], ['management', managementUser]]) {
    const getsBefore = site.gets.length;
    const history = await reports(getHistory('payroll'), user);
    const raw = await history.text();
    histories.push({
      label,
      bytes: Buffer.byteLength(raw),
      downloaded: site.gets.length - getsBefore,
      raw,
    });
  }
  const summary = histories
    .map((history) => `${history.label} ${history.bytes} bytes, ${history.downloaded} blobs`)
    .join('; ');
  for (const history of histories) {
    assert.ok(history.bytes < BUFFERED_PAYLOAD_LIMIT, summary);
    assert.equal(history.raw.includes(marker), false, summary);
  }

  const retained = storeEntries().map(([, payload]) => payload).join('\n');
  assert.equal(retained.includes(marker), false);
});
