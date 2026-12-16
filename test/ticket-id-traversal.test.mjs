/**
 * Ticket ids are caller input. A signed-in user must not be able to aim that
 * id at another store and read or replace a department report.
 *
 * These tests drive the real /api/tickets handler and the blobs client this
 * app depends on. They fail while a crafted id still resolves onto a report
 * key, and they pass once every ticket read and update stays inside tickets
 * this app created.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { getStore, setEnvironmentContext } from '@netlify/blobs';
import { BlobsServer } from '@netlify/blobs/server';
import { canRead, canWrite } from '../netlify/lib/auth.mjs';
import reportsHandler from '../netlify/functions/reports.mjs';
import ticketsHandler from '../netlify/functions/tickets.mjs';

const PAYROLL_PAY = 18420;
const MARKETING_REVENUE = 73210;

const REPORTS = [
  {
    department: 'payroll',
    period: '2026-W34',
    key: 'payroll/2026-W34',
    sentinel: PAYROLL_PAY,
    record: {
      department: 'payroll',
      period: '2026-W34',
      data: {
        w2_salary: PAYROLL_PAY,
        w2_hourly: 3100,
        shooters: 9600,
        editors: 4100,
        vas: 2200,
      },
      submittedBy: 'payroll-lead@example.test',
      submittedByName: 'Payroll Lead',
      source: 'app',
    },
  },
  {
    department: 'marketing',
    period: '2026-10',
    key: 'marketing/2026-10',
    sentinel: MARKETING_REVENUE,
    record: {
      department: 'marketing',
      period: '2026-10',
      data: { commercial_revenue: MARKETING_REVENUE, revenue_generated: 12000 },
      submittedBy: 'marketing-lead@example.test',
      submittedByName: 'Marketing Lead',
      source: 'app',
    },
  },
];

function identity(email, roles) {
  return {
    clientContext: {
      user: {
        email,
        user_metadata: { full_name: email },
        app_metadata: { roles },
      },
    },
  };
}

const nobody = identity('nobody@example.test', []);
const photo = identity('photo@example.test', ['photo']);
const planner = identity('planner@example.test', ['planning']);

/**
 * Ids a caller can put in the ticket query or JSON body. Each one is built so
 * the blobs client, which inserts the key into a URL, leaves the tickets store
 * and drops the suffix the lookup appends.
 */
function crossStoreIds(department, period) {
  const storeAndKey = `site:mmc-reports/${department}/${period}`;
  return [
    { name: 'parent-segments-and-hash', id: `../../${storeAndKey}#` },
    { name: 'parent-segments-and-question', id: `../../${storeAndKey}?` },
    {
      name: 'backslashes-and-hash',
      id: `..\\..\\site:mmc-reports\\${department}\\${period}#`,
    },
    {
      name: 'percent-encoded-dots-and-hash',
      id: `%2e%2e/%2e%2e/site:mmc-reports/${department}/${period}#`,
    },
  ];
}

function reportsStore() {
  return getStore({ name: 'mmc-reports', consistency: 'strong' });
}

async function storedReport(key) {
  return reportsStore().get(key, { type: 'json' });
}

let server;
let directory;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ticket-id-traversal-'));
  server = new BlobsServer({
    directory,
    token: 'placeholder-blobs-token',
  });
  const started = await server.start();
  setEnvironmentContext({
    siteID: 'site-under-test',
    token: 'placeholder-blobs-token',
    edgeURL: started.address,
    uncachedEdgeURL: started.address,
  });
  for (const report of REPORTS) {
    await reportsStore().setJSON(report.key, report.record);
  }
});

after(async () => {
  await server?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe('department reports stay outside ticket ids', { concurrency: false }, () => {
  test('an account that cannot read a department cannot read its report through a ticket id', async () => {
    assert.equal(canRead({ email: 'nobody@example.test', roles: [] }, 'payroll'), false);
    assert.equal(canRead({ email: 'photo@example.test', roles: ['photo'] }, 'payroll'), false);
    assert.equal(canRead({ email: 'nobody@example.test', roles: [] }, 'marketing'), false);

    for (const report of REPORTS) {
      const before = structuredClone(await storedReport(report.key));
      assert.equal(before.data.w2_salary ?? before.data.commercial_revenue, report.sentinel);

      const reportsUrl = new URL('https://dashboard.test/api/reports');
      reportsUrl.searchParams.set('department', report.department);
      reportsUrl.searchParams.set('period', report.period);
      for (const caller of [nobody, photo]) {
        const denied = await reportsHandler(new Request(reportsUrl), caller);
        const deniedBody = await denied.text();
        assert.notEqual(denied.status, 200);
        assert.equal(deniedBody.includes(String(report.sentinel)), false);
      }

      for (const caller of [nobody, photo]) {
        for (const crafted of crossStoreIds(report.department, report.period)) {
          const url = new URL('https://dashboard.test/api/tickets');
          url.searchParams.set('id', crafted.id);
          const response = await ticketsHandler(new Request(url), caller);
          const body = await response.text();
          assert.equal(
            body.includes(String(report.sentinel)),
            false,
            `${caller.clientContext.user.email} read ${report.key} with ${crafted.name}`,
          );
          assert.deepEqual(
            await storedReport(report.key),
            before,
            `${crafted.name} changed ${report.key} during a ticket read`,
          );
        }
      }
    }
  });

  test('a planning account cannot replace another department report through a ticket update', async () => {
    const plannerUser = { email: 'planner@example.test', roles: ['planning'] };
    assert.equal(canWrite(plannerUser, 'payroll'), false);
    assert.equal(canWrite(plannerUser, 'marketing'), false);

    for (const report of REPORTS) {
      const reportsResponse = await reportsHandler(new Request('https://dashboard.test/api/reports', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          department: report.department,
          period: report.period,
          data: report.record.data,
        }),
      }), planner);
      const reportsBody = await reportsResponse.text();
      assert.notEqual(reportsResponse.status, 200);
      assert.equal(reportsBody.includes(String(report.sentinel)), false);

      for (const crafted of crossStoreIds(report.department, report.period)) {
        await reportsStore().setJSON(report.key, report.record);
        const before = structuredClone(await storedReport(report.key));

        const response = await ticketsHandler(new Request('https://dashboard.test/api/tickets', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            id: crafted.id,
            note: 'replace the stored report',
            changes: { status: 'closed' },
          }),
        }), planner);
        const body = await response.text();
        assert.equal(
          body.includes(String(report.sentinel)),
          false,
          `planning update with ${crafted.name} returned ${report.key}`,
        );
        assert.deepEqual(
          await storedReport(report.key),
          before,
          `planning update with ${crafted.name} replaced ${report.key}`,
        );
      }
    }
  });
});
