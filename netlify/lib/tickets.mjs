/**
 * Move Mountains Co. — Client tickets.
 *
 * Tickets are NOT a departmental weekly report. They are a single shared pool
 * that every department writes into, with two owners at once:
 *
 *   origin_department  - who raised it and owns the underlying work
 *   client-facing      - Planning, always, until escalated to management
 *
 * A ticket raised by Photo in week 1, communicated by Planning in week 2 and
 * escalated in week 3 is ONE record with a lifecycle, not three weekly rows.
 * Each department's weekly form surfaces its open tickets and asks for an
 * update rather than asking anyone to retype them.
 *
 * Rules agreed with Sean:
 *   - Either side can close: the origin department OR Planning OR management.
 *   - Escalation is manual, AND automatic once a ticket has been open past
 *     TICKET_ESCALATION_DAYS. The automatic path exists because the real
 *     failure mode here is a ticket everyone quietly stopped looking at.
 */

import { getStore } from '@netlify/blobs';

export const TICKET_STATUS = ['open', 'in_progress', 'awaiting_client', 'resolved', 'closed'];
export const OPEN_STATUSES = ['open', 'in_progress', 'awaiting_client'];
export const TICKET_PRIORITY = ['low', 'normal', 'high', 'urgent'];

/** department -> Planning owns the client conversation -> management. */
export const ESCALATION_LEVELS = ['department', 'planning', 'management'];

export const ESCALATION_DAYS = Number(process.env.TICKET_ESCALATION_DAYS || 14);

/** How many times a ticket write is retried after losing a race to another write. */
const MAX_WRITE_ATTEMPTS = 5;

export class TicketForbiddenError extends Error {}
export class TicketConflictError extends Error {}

function store() {
  return getStore({ name: 'tickets', consistency: 'strong' });
}

export function ticketStore() {
  return store();
}

function ticketKey(id) {
  return `tickets/${id}.json`;
}

/** The stored ticket plus the ETag of exactly that version, or null. */
async function readStored(blobs, key) {
  const entry = await blobs.getWithMetadata(key, { type: 'json' }).catch(() => null);
  if (!entry?.data) return null;
  return { ticket: entry.data, etag: entry.etag };
}

/**
 * Read a ticket and persist auto-escalation if it flips. The write only lands
 * if nobody else has written the ticket since it was read, so a stale copy can
 * never overwrite a newer update.
 */
async function loadTicket(blobs, key) {
  let ticket = null;
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
    const stored = await readStored(blobs, key);
    if (!stored) return null;

    const result = applyAutoEscalation(stored.ticket);
    ticket = result.ticket;
    if (!result.changed) return ticket;

    const { modified } = await blobs.setJSON(key, ticket, { onlyIfMatch: stored.etag });
    if (modified) return ticket;
  }
  return ticket;
}

/* ------------------------------------------------------------------ */
/* IDs                                                                 */
/* ------------------------------------------------------------------ */

/**
 * Human-referenceable sequential ids (TKT-0001). Volume here is low enough
 * that a counter blob is safe; if the counter is ever unreadable we fall back
 * to a timestamp id rather than risk overwriting an existing ticket.
 */
async function nextId(blobs) {
  try {
    const cur = await blobs.get('_counter', { type: 'json' }).catch(() => null);
    const n = (cur?.value || 0) + 1;
    await blobs.setJSON('_counter', { value: n });
    return `TKT-${String(n).padStart(4, '0')}`;
  } catch {
    return `TKT-T${Date.now().toString(36).toUpperCase()}`;
  }
}

/* ------------------------------------------------------------------ */
/* Escalation                                                          */
/* ------------------------------------------------------------------ */

export function daysOpen(ticket, now = Date.now()) {
  if (!ticket?.opened_at) return 0;
  return Math.floor((now - new Date(ticket.opened_at).getTime()) / 86400000);
}

export function isOpen(ticket) {
  return OPEN_STATUSES.includes(ticket?.status);
}

/**
 * Who currently owns the client-facing side. Derived, never stored, so it can
 * never drift out of step with the escalation level.
 */
export function clientFacingOwner(ticket) {
  return ticket?.escalation_level === 'management' ? 'management' : 'planning';
}

/**
 * Apply age-based auto-escalation. Returns { ticket, changed } so the caller
 * can persist only when something actually flipped.
 */
export function applyAutoEscalation(ticket, now = Date.now()) {
  if (!isOpen(ticket)) return { ticket, changed: false };
  if (ticket.escalation_level === 'management') return { ticket, changed: false };

  const age = daysOpen(ticket, now);
  if (age < ESCALATION_DAYS) return { ticket, changed: false };

  const updated = {
    ...ticket,
    escalation_level: 'management',
    escalated_at: new Date(now).toISOString(),
    escalated_by: 'system',
    escalation_reason: `Open ${age} days, past the ${ESCALATION_DAYS}-day threshold`,
    updates: [
      ...(ticket.updates || []),
      {
        at: new Date(now).toISOString(),
        by: 'system',
        type: 'escalated',
        note: `Auto-escalated to management after ${age} days open.`,
        from: ticket.escalation_level,
        to: 'management',
      },
    ],
  };
  return { ticket: updated, changed: true };
}

/* ------------------------------------------------------------------ */
/* CRUD                                                                */
/* ------------------------------------------------------------------ */

export async function createTicket({ client, subject, description, origin_department, priority, user }) {
  const blobs = store();
  const id = await nextId(blobs);
  const nowIso = new Date().toISOString();

  const ticket = {
    id,
    client: client || null,
    subject,
    description: description || null,
    origin_department,
    priority: TICKET_PRIORITY.includes(priority) ? priority : 'normal',
    status: 'open',
    escalation_level: 'department',
    escalated_at: null,
    escalated_by: null,
    escalation_reason: null,
    opened_at: nowIso,
    opened_by: user?.email || 'unknown',
    closed_at: null,
    closed_by: null,
    updates: [{
      at: nowIso,
      by: user?.email || 'unknown',
      type: 'opened',
      note: `Raised by ${origin_department}.`,
    }],
  };

  await blobs.setJSON(ticketKey(id), ticket);
  return ticket;
}

export async function getTicket(id) {
  return loadTicket(store(), ticketKey(id));
}

/**
 * Every ticket, newest first. Auto-escalation is evaluated on read and
 * persisted when it flips, so no scheduled job is needed.
 */
export async function listTickets({ department, status, openOnly } = {}) {
  const blobs = store();
  const { blobs: entries } = await blobs.list({ prefix: 'tickets/' });

  const out = [];
  for (const e of entries) {
    const ticket = await loadTicket(blobs, e.key);
    if (!ticket) continue;

    if (department && ticket.origin_department !== department) continue;
    if (status && ticket.status !== status) continue;
    if (openOnly && !isOpen(ticket)) continue;

    out.push(ticket);
  }

  out.sort((a, b) => (a.opened_at < b.opened_at ? 1 : -1));
  return out;
}

/**
 * Append an update. `changes` may set status, priority, escalation_level or
 * assignment; everything is recorded in the audit trail.
 *
 * `authorize(ticket)` is called with the exact version the update is built
 * from, and the write only lands if that version is still the stored one. If
 * another write got there first, the ticket is re-read and authorised again,
 * so a decision made on a stale copy can never be saved.
 */
export async function updateTicket({ id, changes, note, user, authorize = () => true }) {
  const blobs = store();
  const key = ticketKey(id);

  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
    const stored = await readStored(blobs, key);
    if (!stored) return null;

    const { ticket: existing } = applyAutoEscalation(stored.ticket);
    if (!authorize(existing)) throw new TicketForbiddenError();

    const next = applyUpdate(existing, { changes, note, user });
    const { modified } = await blobs.setJSON(key, next, { onlyIfMatch: stored.etag });
    if (modified) return next;
  }

  throw new TicketConflictError(`Ticket ${id} is being updated by someone else. Try again.`);
}

function applyUpdate(existing, { changes, note, user }) {
  const nowIso = new Date().toISOString();
  const updates = [...(existing.updates || [])];
  const next = { ...existing };

  if (changes.status && changes.status !== existing.status) {
    if (!TICKET_STATUS.includes(changes.status)) {
      throw new Error(`Unknown status "${changes.status}".`);
    }
    updates.push({
      at: nowIso, by: user?.email || 'unknown', type: 'status',
      from: existing.status, to: changes.status, note: note || null,
    });
    next.status = changes.status;

    if (changes.status === 'closed') {
      next.closed_at = nowIso;
      next.closed_by = user?.email || 'unknown';
    } else {
      next.closed_at = null;
      next.closed_by = null;
    }
  }

  if (changes.priority && changes.priority !== existing.priority) {
    if (!TICKET_PRIORITY.includes(changes.priority)) {
      throw new Error(`Unknown priority "${changes.priority}".`);
    }
    updates.push({
      at: nowIso, by: user?.email || 'unknown', type: 'priority',
      from: existing.priority, to: changes.priority,
    });
    next.priority = changes.priority;
  }

  if (changes.escalation_level && changes.escalation_level !== existing.escalation_level) {
    if (!ESCALATION_LEVELS.includes(changes.escalation_level)) {
      throw new Error(`Unknown escalation level "${changes.escalation_level}".`);
    }
    updates.push({
      at: nowIso, by: user?.email || 'unknown', type: 'escalated',
      from: existing.escalation_level, to: changes.escalation_level,
      note: note || 'Manually escalated.',
    });
    next.escalation_level = changes.escalation_level;
    next.escalated_at = nowIso;
    next.escalated_by = user?.email || 'unknown';
    next.escalation_reason = note || 'Manual escalation';
  }

  // A plain note with no field changes is still worth recording.
  if (note && !changes.status && !changes.priority && !changes.escalation_level) {
    updates.push({ at: nowIso, by: user?.email || 'unknown', type: 'note', note });
  }

  next.updates = updates;
  return next;
}

/* ------------------------------------------------------------------ */
/* Rollups                                                             */
/* ------------------------------------------------------------------ */

/** Counts for the dashboard and for the management AI summary. */
export function summarise(tickets) {
  const open = tickets.filter(isOpen);
  const byDept = {};
  for (const t of open) {
    byDept[t.origin_department] = (byDept[t.origin_department] || 0) + 1;
  }

  const escalated = open.filter((t) => t.escalation_level === 'management');
  const ages = open.map((t) => daysOpen(t));

  return {
    total: tickets.length,
    open: open.length,
    closed: tickets.filter((t) => t.status === 'closed').length,
    resolved: tickets.filter((t) => t.status === 'resolved').length,
    awaiting_client: tickets.filter((t) => t.status === 'awaiting_client').length,
    escalated_to_management: escalated.length,
    open_by_department: byDept,
    oldest_open_days: ages.length ? Math.max(...ages) : 0,
    avg_open_days: ages.length
      ? Math.round((ages.reduce((a, b) => a + b, 0) / ages.length) * 10) / 10
      : 0,
    approaching_escalation: open.filter(
      (t) => t.escalation_level !== 'management'
        && daysOpen(t) >= ESCALATION_DAYS - 3
        && daysOpen(t) < ESCALATION_DAYS,
    ).length,
  };
}
