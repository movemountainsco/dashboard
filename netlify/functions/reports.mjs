/**
 * /api/reports
 *
 *   GET  /api/reports?department=payroll              -> newest page of reports
 *   GET  /api/reports?department=payroll&before=2025-W10 -> next (older) page
 *   GET  /api/reports?department=payroll&period=2026-W34 -> one report
 *   POST /api/reports  { department, period, data }   -> create or update
 *
 * Every request is checked against the caller's Identity roles. A department
 * head can only ever touch their own department; management can touch any.
 */

import {
  getUser, canRead, canWrite, json, unauthorized, forbidden, badRequest,
} from '../lib/auth.mjs';
import { DEPARTMENTS } from '../lib/schema.mjs';
import { isFilingPeriod } from '../lib/periods.mjs';
import { cleanReportData } from '../lib/report-data.mjs';
import {
  getReport, listReportsPage, listReportsForPeriod, putReport, isPerPerson,
} from '../lib/store.mjs';

/** Periods returned per history page. Follow `nextBefore` for older ones. */
const HISTORY_PAGE_PERIODS = 52;

export default async (req, context) => {
  const user = getUser(context);
  if (!user) return unauthorized();

  if (req.method === 'GET') return handleGet(req, user);
  if (req.method === 'POST') return handlePost(req, user);
  return json({ error: 'Method not allowed' }, 405);
};

async function handleGet(req, user) {
  const url = new URL(req.url);
  const department = url.searchParams.get('department');
  const period = url.searchParams.get('period');
  const submitter = url.searchParams.get('submitter');
  const mine = url.searchParams.get('mine') === 'true';

  if (!department || !DEPARTMENTS[department]) {
    return badRequest('Unknown department.');
  }
  if (!canRead(user, department)) return forbidden();

  // `mine=true` is how a planner asks for their own report without needing to
  // know or spell their own email.
  const who = mine ? user.email : submitter;

  if (period) {
    // Per-person department with no specific person asked for: return every
    // planner's report for that week rather than arbitrarily picking one.
    if (isPerPerson(department) && !who) {
      const reports = await listReportsForPeriod(department, period);
      return json({ reports, perPerson: true });
    }
    const report = await getReport(department, period, who);
    return json({ report });
  }

  const before = url.searchParams.get('before');
  if (before !== null && !/^\d{4}-(W\d{2}|\d{2})$/.test(before)) {
    return badRequest('`before` must be a period key.');
  }

  const { reports, nextBefore } = await listReportsPage(department, {
    submitter: who,
    before: before || undefined,
    limit: HISTORY_PAGE_PERIODS,
  });
  return json({ reports, nextBefore, perPerson: isPerPerson(department) });
}

async function handlePost(req, user) {
  let body;
  try {
    body = await req.json();
  } catch {
    return badRequest('Request body must be JSON.');
  }

  const { department, period, data } = body || {};

  if (!department || !DEPARTMENTS[department]) {
    return badRequest('Unknown department.');
  }
  if (!canWrite(user, department)) return forbidden();

  const dept = DEPARTMENTS[department];
  if (!isFilingPeriod(dept.cadence, period)) {
    return badRequest(
      dept.cadence === 'monthly'
        ? 'Period must be a month from the last two years, e.g. 2026-08.'
        : 'Period must be a week from the last two years, e.g. 2026-W34.',
    );
  }

  // Only accept keys the schema knows about, with bounded values. Stops a
  // stale or tampered client from writing junk into the store.
  const checked = cleanReportData(dept, data);
  if (checked.error) return badRequest(checked.error);
  const clean = checked.data;

  const missing = dept.fields
    .filter((f) => f.required)
    .filter((f) => clean[f.key] === undefined || clean[f.key] === null || clean[f.key] === '')
    .map((f) => f.label);

  if (missing.length) {
    return badRequest(`Please fill in: ${missing.join(', ')}`);
  }

  const report = await putReport({ department, period, data: clean, user });
  return json({ report, ok: true });
}

export const config = {
  path: '/api/reports',
};
