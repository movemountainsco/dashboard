/**
 * Unauthenticated visitors must not receive department figures that the
 * Identity-gated reports API withholds.
 *
 * The request chain is the one Netlify uses for this site:
 *   1. A function whose route matches (and does not prefer the static file)
 *      handles the request. Routes come from each function's `config.path`
 *      via `@netlify/zip-it-and-ship-it` getRoutes, matched the way
 *      netlify-cli 27.29.0 `netlify-function.js` matchURLPath does.
 *   2. Otherwise redirect rules parsed by `@netlify/redirect-parser` and
 *      matched by `@netlify/redirect-matcher` apply. An existing file in the
 *      publish directory is served as itself when the matched rule is not
 *      `force` (netlify-cli 27.29.0 `dist/utils/proxy.js` serveRedirect, and
 *      `@netlify/redirects` 4.1.5 RedirectsHandler.handle).
 *   3. The file bytes come from `@netlify/static` 4.0.1 StaticHandler, which
 *      also resolves extensionless and trailing-slash HTML paths.
 *
 * This file does not load a Deno edge runtime. The site ships no edge
 * functions; an edge function added later is outside this test.
 */

import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { resolveConfig } from '@netlify/config';
import { parseAllRedirects } from '@netlify/redirect-parser';
import { createMatcher } from '@netlify/redirect-matcher';
import { StaticHandler } from '@netlify/static';
import { getRoutes } from '@netlify/zip-it-and-ship-it/dist/utils/routes.js';

import reports from '../netlify/functions/reports.mjs';
import session from '../netlify/functions/session.mjs';
import tickets from '../netlify/functions/tickets.mjs';
import { canRead } from '../netlify/lib/auth.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CURRENCY = /\$[\d,]+\.\d{2}/g;

function section(html, id) {
  const match = html.match(new RegExp(`<section\\b[^>]*\\bid="${id}"[\\s\\S]*?</section>`, 'i'));
  return match ? match[0] : '';
}

function currencyAmounts(text) {
  return text.match(CURRENCY) || [];
}

/**
 * Categories of internal report data the signed-in app limits by department
 * role. A hit is the disclosure itself, not a particular filename or fix.
 */
export function restrictedDisclosures(raw) {
  const found = new Set();
  for (const body of expandBodies(raw)) {
    const payrollHistory = body.match(
      /\{[^{}]*\bd:"\d{4}-\d{2}-\d{2}"[^{}]*\btot:\d+(?:\.\d+)?[^{}]*\bytd:\d+(?:\.\d+)?/g,
    );
    if (payrollHistory && payrollHistory.length >= 2) found.add('payroll-history');

    const payroll = section(body, 'report-payroll');
    if (
      payroll
      && /payroll|paid out|ytd/i.test(payroll)
      && currencyAmounts(payroll).length >= 2
    ) {
      found.add('payroll-line-items');
      found.add('ytd-pay');
    }

    const overview = section(body, 'report-overview');
    if (/ytd paid|ytd total paid out|total paid out this week/i.test(overview + payroll)) {
      found.add('ytd-pay');
    }

    const sales = section(body, 'report-sales');
    const revenueText = `${overview}\n${sales}`;
    if (/revenue/i.test(revenueText) && currencyAmounts(revenueText).length >= 1) {
      found.add('revenue');
    }
    if (/overdue/i.test(revenueText) && currencyAmounts(revenueText).length >= 1) {
      found.add('overdue-balances');
    }

    const orders = section(body, 'report-orders');
    const clientNames = [...orders.matchAll(/class="cat-name"[^>]*>([^<]+)/g)]
      .map((match) => match[1].trim())
      .filter((name) => /[A-Za-z]{2,}.*\+.*[A-Za-z]{2,}/.test(name));
    if (clientNames.length >= 2) found.add('named-clients');
  }
  return [...found];
}

function expandBodies(raw) {
  const bodies = [raw];
  const compact = raw.replace(/\s+/g, '');
  if (compact.length > 200 && /^[A-Za-z0-9+/=]+$/.test(compact)) {
    const decoded = Buffer.from(compact, 'base64').toString('utf8');
    if (decoded.includes('<') || /payroll|revenue|overdue/i.test(decoded)) bodies.push(decoded);
  }
  return bodies;
}

function routeMatches(route, pathname, method) {
  let requestPath = pathname !== '/' && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  requestPath = requestPath.toLowerCase();
  if (route.methods && route.methods.length !== 0 && !route.methods.includes(method)) return false;
  if ('literal' in route && route.literal !== undefined) return requestPath === route.literal;
  if ('expression' in route && route.expression !== undefined) {
    return new RegExp(route.expression).test(requestPath);
  }
  return false;
}

async function loadFunctions(dir) {
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const loaded = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!/\.(mjs|js|cjs|ts)$/.test(entry.name)) continue;
    const mod = await import(pathToFileURL(path.join(dir, entry.name)).href);
    const config = mod.config || {};
    const routes = getRoutes(entry.name, config.path).map((route) => ({
      ...route,
      methods: config.method || [],
      prefer_static: Boolean(config.preferStatic),
    }));
    const excluded = getRoutes(entry.name, config.excludedPath);
    if (typeof mod.default !== 'function') continue;
    loaded.push({ name: entry.name, handler: mod.default, routes, excluded });
  }
  return loaded;
}

function matchingFunction(functions, pathname, method) {
  for (const func of functions) {
    const route = func.routes.find((candidate) => routeMatches(candidate, pathname, method));
    if (!route) continue;
    const excluded = func.excluded.some((candidate) => routeMatches(candidate, pathname, method));
    if (excluded) continue;
    return { ...func, route };
  }
  return null;
}

async function loadSite() {
  const config = await resolveConfig({
    config: path.join(root, 'netlify.toml'),
    cwd: root,
    offline: true,
    mode: 'cli',
  });
  const publishDir = config.config.build.publish;
  const functionsDir = config.config.functionsDirectory;
  const parsed = await parseAllRedirects({
    redirectsFiles: [
      path.join(publishDir, '_redirects'),
      path.join(root, '_redirects'),
    ],
    netlifyConfigPath: config.configPath,
    configRedirects: config.config.redirects || [],
    minimal: false,
  });
  if (parsed.errors.length) {
    throw new Error(parsed.errors.map((error) => error.message).join('\n'));
  }
  const matcher = await createMatcher(parsed.redirects);
  const staticHandler = new StaticHandler({ directory: publishDir });
  const functions = await loadFunctions(functionsDir);
  return { publishDir, matcher, staticHandler, functions };
}

async function staticFile(staticHandler, url) {
  const match = await staticHandler.match(new Request(url));
  if (!match) return null;
  return () => match.handle();
}

/**
 * One unauthenticated (or caller-supplied) request through the publish chain.
 * Same-origin redirects are followed because a visitor follows them.
 */
async function dispatch(site, url, headers, hops = 0) {
  if (hops > 5) throw new Error(`Too many redirects for ${url}`);
  const request = new Request(url, { method: 'GET', headers });
  const requestUrl = new URL(request.url);
  const pathname = decodeURIComponent(requestUrl.pathname);

  const func = matchingFunction(site.functions, pathname, 'GET');
  if (func) {
    const file = await staticFile(site.staticHandler, request.url);
    if (!(func.route.prefer_static && file)) {
      const response = await func.handler(request, {});
      return follow(site, response, url, headers, hops);
    }
  }

  const redirect = site.matcher.match({
    scheme: requestUrl.protocol.replace(/:$/, ''),
    host: requestUrl.hostname,
    path: pathname,
    query: requestUrl.search.slice(1),
    headers: Object.fromEntries(request.headers.entries()),
    cookies: {},
  });

  const file = await staticFile(site.staticHandler, request.url);
  if (file && !(redirect && redirect.force)) {
    return file();
  }

  if (redirect && redirect.type === 'forcedNotFound') {
    return new Response('Not found', { status: 404 });
  }
  if (redirect && redirect.type === 'match') {
    if (redirect.force && redirect.status === 404) {
      return new Response('Not found', { status: 404 });
    }
    const target = new URL(redirect.to, request.url);
    if (redirect.status >= 300 && redirect.status < 400) {
      return follow(
        site,
        new Response(null, { status: redirect.status, headers: { location: target.href } }),
        url,
        headers,
        hops,
      );
    }
    const rewritten = await staticFile(site.staticHandler, target.href);
    if (rewritten) return rewritten();
    const rewrittenFunction = matchingFunction(site.functions, decodeURIComponent(target.pathname), 'GET');
    if (rewrittenFunction && !rewrittenFunction.route.prefer_static) {
      const response = await rewrittenFunction.handler(new Request(target.href, { headers }), {});
      return follow(site, response, target.href, headers, hops);
    }
  }

  return new Response('Not found', { status: 404 });
}

async function follow(site, response, url, headers, hops) {
  if (response.status < 300 || response.status >= 400) return response;
  const location = response.headers.get('location');
  if (!location) return response;
  const next = new URL(location, url);
  if (next.origin !== new URL(url).origin) return response;
  return dispatch(site, next.href, headers, hops + 1);
}

async function filesUnder(dir) {
  const found = [];
  async function walk(current) {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) found.push(full);
    }
  }
  await walk(dir);
  return found;
}

function urlsForPublishFile(publishDir, file) {
  const rel = path.relative(publishDir, file).split(path.sep).join('/');
  const urls = [new URL(`/${rel}`, 'http://localhost').href];
  if (rel.endsWith('.html')) {
    const stem = rel.slice(0, -'.html'.length);
    urls.push(new URL(stem === 'index' ? '/' : `/${stem}`, 'http://localhost').href);
    urls.push(new URL(stem === 'index' ? '/' : `/${stem}/`, 'http://localhost').href);
  }
  return urls;
}

const anonymousHeaders = {};
const untrustedHeaders = {
  authorization: 'Bearer placeholder',
  cookie: 'nf_jwt=placeholder',
};

test('unauthenticated responses from the published site do not disclose restricted department figures', async () => {
  const site = await loadSite();
  try {
    const files = await filesUnder(site.publishDir);
    const urls = new Set();
    for (const file of files) {
      for (const url of urlsForPublishFile(site.publishDir, file)) urls.add(url);
    }
    // Copies outside the publish directory stay unreachable only while the
    // publish directory does not include them. Request the paths anyway.
    for (const extra of [
      '/dashboard.html',
      '/dashboard',
      '/dashboard/',
      '/dashboard.html?week=latest',
      '/%64ashboard.html',
      '/archive/index-2026-07-11-full.html',
      '/tmp/chunk_01.b64',
      '/index.html',
    ]) {
      urls.add(new URL(extra, 'http://localhost').href);
    }

    const leaks = [];
    for (const headers of [anonymousHeaders, untrustedHeaders]) {
      for (const url of urls) {
        const response = await dispatch(site, url, headers);
        const body = await response.text();
        const disclosed = restrictedDisclosures(body);
        if (disclosed.length) {
          leaks.push({ url, status: response.status, disclosed });
        }
      }
    }

    assert.deepEqual(
      leaks,
      [],
      'An unauthenticated request received department figures the reports API withholds',
    );
  } finally {
    site.matcher.close();
  }
});

test('the reports API withholds payroll, sales, and client tickets without the department role', async () => {
  assert.equal(canRead(null, 'payroll'), false);
  assert.equal(canRead(null, 'sales'), false);

  const anonymousPayroll = await reports(
    new Request('http://localhost/api/reports?department=payroll'),
    {},
  );
  assert.equal(anonymousPayroll.status, 401);
  assert.deepEqual(restrictedDisclosures(await anonymousPayroll.text()), []);

  const anonymousSales = await reports(
    new Request('http://localhost/api/reports?department=sales'),
    {},
  );
  assert.equal(anonymousSales.status, 401);

  const anonymousSession = await session(new Request('http://localhost/api/session'), {});
  assert.equal(anonymousSession.status, 401);

  const anonymousTickets = await tickets(new Request('http://localhost/api/tickets'), {});
  assert.equal(anonymousTickets.status, 401);

  const photoUser = {
    clientContext: {
      user: {
        email: 'photo-user@example.com',
        app_metadata: { roles: ['photo'] },
      },
    },
  };
  assert.equal(canRead(
    { email: 'photo-user@example.com', roles: ['photo'] },
    'payroll',
  ), false);
  const photoPayroll = await reports(
    new Request('http://localhost/api/reports?department=payroll'),
    photoUser,
  );
  assert.equal(photoPayroll.status, 403);
  assert.deepEqual(restrictedDisclosures(await photoPayroll.text()), []);

  const schedulingUser = {
    clientContext: {
      user: {
        email: 'scheduling-user@example.com',
        app_metadata: { roles: ['scheduling'] },
      },
    },
  };
  const schedulingPayroll = await reports(
    new Request('http://localhost/api/reports?department=payroll'),
    schedulingUser,
  );
  assert.equal(schedulingPayroll.status, 403);

  // The same handlers, reached by URL through the publish chain, still refuse.
  const site = await loadSite();
  try {
    for (const url of [
      'http://localhost/api/reports?department=payroll',
      'http://localhost/api/reports?department=sales',
      'http://localhost/api/session',
      'http://localhost/api/tickets',
    ]) {
      const response = await dispatch(site, url, anonymousHeaders);
      const body = await response.text();
      assert.notEqual(response.status, 200, url);
      assert.deepEqual(restrictedDisclosures(body), [], url);
    }
  } finally {
    site.matcher.close();
  }
});
