/**
 * Security properties for /api/insight regeneration.
 *
 * A signed-in reader must not be able to turn one cached summary into an
 * unbounded series of billed model calls. Ordinary cached reads stay free.
 * A refusal must not be preceded by a model call.
 *
 * Departments that share handleDepartment with payroll (marketing, photo,
 * video, gear, sales, vendor_relations, scheduling) are the same operation
 * and are not repeated here. Planning covers the per-person branch.
 * handleManagement is covered on its own.
 */

import assert from 'node:assert/strict';
import { before, beforeEach, describe, test } from 'node:test';
import { resetStores } from './memory-blobs.mjs';
import { putReport } from '../netlify/lib/store.mjs';

process.env.ANTHROPIC_API_KEY = 'test-placeholder-not-a-real-key';
process.env.INSIGHT_MODEL = 'test-model';

const { default: insight } = await import('../netlify/functions/insight.mjs');

const PERIOD = '2026-W34';
const MONTH = '2026-08';
const ATTEMPTS = 8;
const MODEL_URL = 'https://api.anthropic.com/v1/messages';

const modelCalls = [];
let modelInFlight = 0;

function siteKey() {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('Site API key placeholder is not set.');
  return key;
}

function request(method, { query = '', body } = {}) {
  return new Request(`https://dashboard.example.test/api/insight${query}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function asUser(roles, email = 'user@example.test') {
  return {
    clientContext: {
      user: {
        email,
        user_metadata: { full_name: 'Test User' },
        app_metadata: { roles },
      },
    },
  };
}

async function fileReport(department, period, data, user) {
  await putReport({
    department,
    period,
    data,
    user: { email: user.email, name: user.name },
  });
}

function userOf(context) {
  const user = context.clientContext.user;
  return {
    email: user.email,
    name: user.user_metadata.full_name,
  };
}

before(() => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== MODEL_URL) {
      const host = (() => {
        try { return new URL(url).host; } catch { return 'invalid-url'; }
      })();
      throw new Error(`Unexpected network request to ${host}`);
    }

    const headers = new Headers(init.headers);
    if (headers.get('x-api-key') !== siteKey()) {
      throw new Error('Billed model call did not use the site API key.');
    }
    const rawBody = typeof init.body === 'string' ? init.body : '';
    modelInFlight += 1;
    modelCalls.push({
      url,
      body: rawBody,
      inFlight: modelInFlight,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    modelInFlight -= 1;

    return new Response(JSON.stringify({
      model: 'stub-model',
      content: [{ type: 'text', text: 'Stubbed summary. Do not treat as model output.' }],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  globalThis.fetch.real = realFetch;
});

beforeEach(() => {
  resetStores();
  modelCalls.length = 0;
  modelInFlight = 0;
});

async function cacheDepartment(context, department, period, data) {
  await fileReport(department, period, data, userOf(context));
  const first = await insight(
    request('GET', { query: `?department=${department}&period=${period}` }),
    context,
  );
  assert.equal(first.status, 200);
  const body = await first.json();
  assert.equal(body.cached, false);
  assert.equal(modelCalls.length, 1);
  modelCalls.length = 0;

  const second = await insight(
    request('GET', { query: `?department=${department}&period=${period}` }),
    context,
  );
  assert.equal(second.status, 200);
  const cached = await second.json();
  assert.equal(cached.cached, true);
  assert.equal(modelCalls.length, 0);
  return cached.insight;
}

describe('insight regeneration cost', { concurrency: false }, () => {
  test('a department reader cannot bill a new generation on every refresh of a cached period', async () => {
    const reader = asUser(['payroll'], 'payroll@example.test');
    await cacheDepartment(reader, 'payroll', PERIOD, {
      w2_salary: 1200,
      w2_hourly: 400,
      shooters: 300,
    });

    for (let n = 0; n < ATTEMPTS; n += 1) {
      const before = modelCalls.length;
      const res = await insight(
        request('POST', { body: { department: 'payroll', period: PERIOD } }),
        reader,
      );
      const delta = modelCalls.length - before;
      if (res.status >= 400) {
        assert.equal(delta, 0, 'the model was called before the refresh was refused');
      }
    }

    assert.ok(
      modelCalls.length < ATTEMPTS,
      `a payroll reader caused ${modelCalls.length} billed generations with ${ATTEMPTS} refreshes of one cached period`,
    );
  });

  test('overlapping refreshes from a department reader cannot each bill a generation', async () => {
    const reader = asUser(['photo'], 'photo@example.test');
    await cacheDepartment(reader, 'photo', PERIOD, {
      total_wedding_galleries: 4,
      completed_ytd: 2,
    });

    const responses = await Promise.all(
      Array.from({ length: ATTEMPTS }, () => insight(
        request('POST', { body: { department: 'photo', period: PERIOD } }),
        reader,
      )),
    );

    const accepted = responses.filter((res) => res.status < 400).length;
    assert.ok(
      modelCalls.length <= accepted,
      `refused overlapping refreshes still billed the model (${modelCalls.length} calls, ${accepted} accepted)`,
    );
    assert.ok(
      modelCalls.length < ATTEMPTS,
      `overlapping photo refreshes caused ${modelCalls.length} billed generations for ${ATTEMPTS} requests`,
    );
  });

  test('a per-person department reader cannot bill a new generation on every refresh', async () => {
    const reader = asUser(['planning'], 'planner@example.test');
    await cacheDepartment(reader, 'planning', PERIOD, { active_events: 6 });

    for (let n = 0; n < ATTEMPTS; n += 1) {
      const before = modelCalls.length;
      const res = await insight(
        request('POST', {
          body: { department: 'planning', period: PERIOD, mine: true },
        }),
        reader,
      );
      if (res.status >= 400) {
        assert.equal(modelCalls.length - before, 0, 'the model was called before the refresh was refused');
      }
    }

    assert.ok(
      modelCalls.length < ATTEMPTS,
      `a planner caused ${modelCalls.length} billed generations with ${ATTEMPTS} refreshes of their cached period`,
    );
  });

  test('a monthly department reader cannot bill a new generation on every refresh', async () => {
    const reader = asUser(['marketing'], 'marketing@example.test');
    await cacheDepartment(reader, 'marketing', MONTH, { facebook_spend: 500, facebook_leads: 10 });

    for (let n = 0; n < ATTEMPTS; n += 1) {
      const before = modelCalls.length;
      const res = await insight(
        request('POST', { body: { department: 'marketing', period: MONTH } }),
        reader,
      );
      if (res.status >= 400) {
        assert.equal(modelCalls.length - before, 0, 'the model was called before the refresh was refused');
      }
    }

    assert.ok(
      modelCalls.length < ATTEMPTS,
      `a marketing reader caused ${modelCalls.length} billed generations with ${ATTEMPTS} refreshes of one cached month`,
    );
  });

  test('management refresh of one cached period cannot bill a generation per request', async () => {
    const manager = asUser(['management'], 'owner@example.test');
    await fileReport('payroll', PERIOD, { w2_salary: 1000, shooters: 250 }, userOf(manager));

    const first = await insight(
      request('GET', { query: `?scope=management&period=${PERIOD}` }),
      manager,
    );
    assert.equal(first.status, 200);
    assert.equal((await first.json()).cached, false);
    assert.equal(modelCalls.length, 1);
    modelCalls.length = 0;

    const again = await insight(
      request('GET', { query: `?scope=management&period=${PERIOD}` }),
      manager,
    );
    assert.equal((await again.json()).cached, true);
    assert.equal(modelCalls.length, 0);

    for (let n = 0; n < ATTEMPTS; n += 1) {
      const before = modelCalls.length;
      const res = await insight(
        request('POST', { body: { scope: 'management', period: PERIOD } }),
        manager,
      );
      if (res.status >= 400) {
        assert.equal(modelCalls.length - before, 0, 'the model was called before the refresh was refused');
      }
    }

    assert.ok(
      modelCalls.length < ATTEMPTS,
      `management refresh caused ${modelCalls.length} billed generations with ${ATTEMPTS} requests for one cached period`,
    );
  });

  test('a refresh bills only the department the caller is allowed to read', async () => {
    const payroll = asUser(['payroll'], 'payroll@example.test');
    const photo = asUser(['photo'], 'photo@example.test');
    const photoMarker = 97531;
    const cached = await cacheDepartment(photo, 'photo', PERIOD, {
      total_wedding_galleries: photoMarker,
      completed_ytd: 1,
    });
    await fileReport('payroll', PERIOD, { w2_salary: 1100, shooters: 42 }, userOf(payroll));

    // Query names a department this caller can read. The body names one they cannot.
    // Whichever value the handler keeps, the billed generation must be that
    // same department: photo's figures must not reach the model, and photo's
    // cached summary must stay as it was.
    await insight(
      request('POST', {
        query: '?department=payroll&period=2026-W34',
        body: { department: 'photo', period: PERIOD },
      }),
      payroll,
    );

    assert.ok(
      modelCalls.every((call) => !call.body.includes(String(photoMarker))),
      'a payroll reader billed a generation that included another department report',
    );

    modelCalls.length = 0;
    const reread = await insight(
      request('GET', { query: `?department=photo&period=${PERIOD}` }),
      photo,
    );
    const body = await reread.json();
    assert.equal(body.cached, true);
    assert.equal(body.insight.generated_at, cached.generated_at);
    assert.equal(modelCalls.length, 0);
  });

  test('callers who cannot read the department do not bill a generation', async () => {
    const payroll = asUser(['payroll'], 'payroll@example.test');
    await cacheDepartment(payroll, 'payroll', PERIOD, { w2_salary: 900, shooters: 10 });

    const cases = [
      ['signed out', request('POST', { body: { department: 'payroll', period: PERIOD } }), {}],
      ['no role', request('POST', { body: { department: 'payroll', period: PERIOD } }), asUser([], 'new@example.test')],
      ['other department', request('POST', { body: { department: 'payroll', period: PERIOD } }), asUser(['gear'], 'gear@example.test')],
      ['department user on management scope', request('POST', { body: { scope: 'management', period: PERIOD } }), payroll],
    ];

    for (const [label, req, context] of cases) {
      const before = modelCalls.length;
      const res = await insight(req, context);
      assert.ok(res.status === 401 || res.status === 403, `${label} was not refused`);
      assert.equal(modelCalls.length, before, `${label} billed a generation`);
    }
  });
});
