/**
 * Runs ticket creates in a separate thread so an in-process lock cannot
 * hide a collision. The parent shares the blob server through the environment
 * the real client already reads (NETLIFY_BLOBS_CONTEXT).
 */
import { parentPort, workerData } from 'node:worker_threads';

const { default: handler } = await import('../netlify/functions/tickets.mjs');

async function post(job) {
  const res = await handler(new Request('https://dashboard.example/api/tickets', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(job.body),
  }), { clientContext: { user: job.user } });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}

const results = await Promise.all(workerData.jobs.map((job) => post(job)));
parentPort.postMessage(results);
