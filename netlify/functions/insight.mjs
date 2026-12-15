/**
 * /api/insight
 *
 *   GET  /api/insight?department=payroll&period=2026-W34
 *        -> the cached AI breakdown for that submission, generating it on
 *           first request.
 *
 *   GET  /api/insight?scope=management&period=2026-W34
 *        -> cross-department executive rollup. Management role only.
 *
 *   POST /api/insight  { department, period }            -> force regenerate
 *   POST /api/insight  { scope: 'management', period }   -> force regenerate
 *
 * Summaries are cached in Blobs so the same week is not re-billed on every
 * page load. Regenerating is always explicit, and every model call is billed
 * to the site key, so generations are limited:
 *   - one forced regeneration per summary per hour, shared by all callers
 *   - USER_GENERATIONS_PER_WINDOW model calls per user per hour
 *   - one generation per summary and MAX_CONCURRENT_GENERATIONS in total
 *     at a time on each function instance
 * A refused request gets a 429 and makes no model call.
 */

import { getStore } from '@netlify/blobs';
import {
  getUser, canRead, json, unauthorized, forbidden, badRequest, isManagement,
} from '../lib/auth.mjs';
import { DEPARTMENTS, DEPARTMENT_KEYS } from '../lib/schema.mjs';
import { isValidPeriod } from '../lib/periods.mjs';
import { getReport, listReports, isPerPerson, submitterSlug } from '../lib/store.mjs';
import {
  buildDepartmentPrompt, buildManagementPrompt, generate,
  DEPT_SYSTEM, MGMT_SYSTEM, isConfigured,
} from '../lib/insight.mjs';

const HISTORY_DEPTH = 8;

const LIMIT_WINDOW_MS = 60 * 60 * 1000;
const USER_GENERATIONS_PER_WINDOW = 12;
const MAX_CONCURRENT_GENERATIONS = 3;

const generating = new Set();

function store() {
  return getStore({ name: 'insights', consistency: 'strong' });
}

function claimStore() {
  return getStore({ name: 'insight-claims', consistency: 'strong' });
}

function tooMany(error, retryAfter) {
  return new Response(JSON.stringify({ ok: false, error, retry_after: retryAfter }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': String(retryAfter) },
  });
}

/** Atomically create `key`. False when it already exists, on any instance. */
async function claim(claims, key, record) {
  const res = await claims.setJSON(key, record, { onlyIfNew: true });
  return res?.modified !== false;
}

/**
 * Run `call` (the billed model call) only if the limits allow it. Returns the
 * call's result, or a 429 Response when refused.
 *
 * The in-process reservation is taken synchronously, before any await, so
 * overlapping requests on one instance cannot all get through. The blob
 * claims use onlyIfNew, so the limits also hold across instances: only the
 * first writer of a claim key gets it.
 */
async function limitedGeneration({ user, cacheKey, refresh }, call) {
  if (generating.has(cacheKey)) {
    return tooMany('This summary is already being generated. Try again shortly.', 30);
  }
  if (generating.size >= MAX_CONCURRENT_GENERATIONS) {
    return tooMany('Too many summaries are being generated right now. Try again shortly.', 30);
  }
  generating.add(cacheKey);

  try {
    const now = Date.now();
    const window = Math.floor(now / LIMIT_WINDOW_MS);
    const retryAfter = Math.max(1, Math.ceil(((window + 1) * LIMIT_WINDOW_MS - now) / 1000));
    const claims = claimStore();
    const record = { by: user.email, at: new Date(now).toISOString(), summary: cacheKey };
    const refreshKey = `refresh/${window}/${cacheKey}`;

    if (refresh && await claims.get(refreshKey)) {
      return tooMany('This summary was already regenerated in the last hour. The saved summary is still available.', retryAfter);
    }

    const userPrefix = `user/${window}/${submitterSlug(user.email)}`;
    let granted = false;
    for (let slot = 0; slot < USER_GENERATIONS_PER_WINDOW && !granted; slot += 1) {
      const slotKey = `${userPrefix}/${slot}`;
      if (await claims.get(slotKey)) continue;
      granted = await claim(claims, slotKey, record);
    }
    if (!granted) {
      return tooMany('You have generated too many AI summaries in the last hour. Try again later.', retryAfter);
    }

    if (refresh && !(await claim(claims, refreshKey, record))) {
      return tooMany('This summary was already regenerated in the last hour. The saved summary is still available.', retryAfter);
    }

    return await call();
  } finally {
    generating.delete(cacheKey);
  }
}

export default async (req, context) => {
  const user = getUser(context);
  if (!user) return unauthorized();

  const url = new URL(req.url);
  let scope = url.searchParams.get('scope');
  let department = url.searchParams.get('department');
  let period = url.searchParams.get('period');
  let submitter = url.searchParams.get('submitter')
    || (url.searchParams.get('mine') === 'true' ? user.email : null);
  let refresh = req.method === 'POST';

  if (req.method === 'POST') {
    let body;
    try {
      body = await req.json();
    } catch {
      return badRequest('Request body must be JSON.');
    }
    scope = body.scope || scope;
    department = body.department || department;
    period = body.period || period;
    submitter = body.submitter || (body.mine ? user.email : submitter);
  } else if (req.method !== 'GET') {
    return json({ error: 'Method not allowed' }, 405);
  }

  if (!isConfigured()) {
    return json({
      ok: false,
      configured: false,
      error: 'AI summaries are not configured yet. Set ANTHROPIC_API_KEY in the site environment variables and redeploy.',
    }, 200);
  }

  if (scope === 'management') return handleManagement({ user, period, refresh });
  return handleDepartment({ user, department, period, refresh, submitter });
};

/* ------------------------------------------------------------------ */

async function handleDepartment({ user, department, period, refresh, submitter }) {
  if (!department || !DEPARTMENTS[department]) return badRequest('Unknown department.');
  if (!canRead(user, department)) return forbidden();

  const dept = DEPARTMENTS[department];
  if (!isValidPeriod(dept.cadence, period)) {
    return badRequest(
      dept.cadence === 'monthly'
        ? 'Period must look like 2026-08.'
        : 'Period must look like 2026-W34.',
    );
  }

  // Per-person departments need their own person's report, not whichever one
  // happened to be written first. Default to the caller when they belong to
  // the department, so a planner opening their own week just works.
  const perPerson = isPerPerson(department);
  const who = perPerson ? (submitter || user.email) : null;

  const key = perPerson
    ? `${department}/${period}/${submitterSlug(who)}.json`
    : `${department}/${period}.json`;
  const blobs = store();

  if (!refresh) {
    const cached = await blobs.get(key, { type: 'json' }).catch(() => null);
    if (cached) return json({ ok: true, cached: true, insight: cached });
  }

  const current = await getReport(department, period, who);
  if (!current) {
    return json({
      ok: false,
      error: perPerson
        ? `No ${dept.label} report on record for ${period} from ${who}.`
        : `No ${dept.label} report on record for ${period}.`,
    }, 404);
  }

  // Newest-first history, excluding the period we are summarising. For a
  // per-person department this is scoped to one person, so a planner is
  // compared against their own prior weeks and not against a colleague's.
  const all = await listReports(department, who ? { submitter: who } : {});
  const older = all
    .filter((r) => r.period < period)
    .sort((a, b) => (a.period < b.period ? 1 : -1));

  const prior = older[0] || null;
  const history = older.slice(0, HISTORY_DEPTH);

  const prompt = buildDepartmentPrompt({
    departmentKey: department,
    period,
    current: current.data,
    prior: prior?.data || null,
    history,
  });

  const result = await limitedGeneration(
    { user, cacheKey: key, refresh },
    () => generate(DEPT_SYSTEM, prompt),
  );
  if (result instanceof Response) return result;
  if (!result.ok) return json({ ok: false, error: result.error }, 502);

  const insight = {
    department,
    period,
    submitter: who,
    text: result.text,
    model: result.model,
    generated_at: new Date().toISOString(),
    based_on: {
      prior_period: prior?.period || null,
      history_periods: history.map((h) => h.period),
    },
  };

  await blobs.setJSON(key, insight);
  return json({ ok: true, cached: false, insight });
}

/* ------------------------------------------------------------------ */

async function handleManagement({ user, period, refresh }) {
  if (!isManagement(user)) return forbidden();
  if (!isValidPeriod('weekly', period)) return badRequest('Period must look like 2026-W34.');

  const key = `management/${period}.json`;
  const blobs = store();

  if (!refresh) {
    const cached = await blobs.get(key, { type: 'json' }).catch(() => null);
    if (cached) return json({ ok: true, cached: true, insight: cached });
  }

  const snapshots = [];
  const missing = [];

  for (const deptKey of DEPARTMENT_KEYS) {
    const dept = DEPARTMENTS[deptKey];
    const all = await listReports(deptKey);
    if (!all.length) { missing.push(deptKey); continue; }

    const sorted = [...all].sort((a, b) => (a.period < b.period ? 1 : -1));

    // Weekly departments match the requested week. Monthly departments use
    // their latest submission, since a week does not map onto a month.
    let match;
    if (dept.cadence === 'monthly') {
      match = sorted[0];
    } else {
      match = sorted.find((r) => r.period === period);
    }

    if (!match) { missing.push(deptKey); continue; }

    const prior = sorted.find((r) => r.period < match.period) || null;
    snapshots.push({
      department: deptKey,
      period: match.period,
      data: match.data,
      prior: prior?.data || null,
    });
  }

  if (!snapshots.length) {
    return json({ ok: false, error: `No submissions on record for ${period}.` }, 404);
  }

  const prompt = buildManagementPrompt({ period, snapshots, missing });
  const result = await limitedGeneration(
    { user, cacheKey: key, refresh },
    () => generate(MGMT_SYSTEM, prompt, 900),
  );
  if (result instanceof Response) return result;
  if (!result.ok) return json({ ok: false, error: result.error }, 502);

  const insight = {
    scope: 'management',
    period,
    text: result.text,
    model: result.model,
    generated_at: new Date().toISOString(),
    departments_included: snapshots.map((s) => s.department),
    departments_missing: missing,
  };

  await blobs.setJSON(key, insight);
  return json({ ok: true, cached: false, insight });
}

export const config = {
  path: '/api/insight',
};
