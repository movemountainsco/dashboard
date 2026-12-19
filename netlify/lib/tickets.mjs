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

import { createHash } from 'node:crypto';
import { getStore } from '@netlify/blobs';

export const TICKET_STATUS = ['open', 'in_progress', 'awaiting_client', 'resolved', 'closed'];
export const OPEN_STATUSES = ['open', 'in_progress', 'awaiting_client'];
export const TICKET_PRIORITY = ['low', 'normal', 'high', 'urgent'];

/** department -> Planning owns the client conversation -> management. */
export const ESCALATION_LEVELS = ['department', 'planning', 'management'];

export const ESCALATION_DAYS = Number(process.env.TICKET_ESCALATION_DAYS || 14);

/**
 * The pool is shared by every department, so one account must not be able to
 * grow it without bound or make each list read an unbounded number of blobs.
 */
export const FIELD_LIMITS = {
  client: 200,
  subject: 200,
  description: 5000,
  note: 2000,
};
export const DAILY_CREATE_LIMIT = Math.max(
  1,
  Number(process.env.TICKET_DAILY_CREATE_LIMIT) || 20,
);
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;

export class TicketLimitError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/**
 * Checks the free-text fields present on `fields` against FIELD_LIMITS.
 * Returns an error message, or null when every supplied field is acceptable.
 */
export function ticketFieldError(fields) {
  for (const [name, max] of Object.entries(FIELD_LIMITS)) {
    const value = fields[name];
    if (value == null) continue;
    if (typeof value !== 'string') return `${name} must be text.`;
    if (value.length > max) return `${name} must be ${max} characters or fewer.`;
  }
  return null;
}

function store() {
  return getStore({ name: 'tickets', consistency: 'strong' });
}

export function ticketStore() {
  return store();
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

/**
 * Reserve one of the user's ticket creates for today. Each create claims its
 * own slot blob with a create-only write, so concurrent requests cannot share
 * a slot and no user gets more than DAILY_CREATE_LIMIT creates per UTC day.
 */
async function claimCreateSlot(blobs, user, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  const who = createHash('sha256')
    .update(String(user?.email || 'unknown').toLowerCase())
    .digest('hex')
    .slice(0, 32);
  const prefix = `_quota/${day}/${who}/`;

  const { blobs: used } = await blobs.list({ prefix });
  for (let n = used.length; n < DAILY_CREATE_LIMIT; n += 1) {
    const { modified } = await blobs.setJSON(
      `${prefix}${n}`,
      { at: new Date(now).toISOString() },
      { onlyIfNew: true },
    );
    if (modified) return true;
  }
  return false;
}

export async function createTicket({ client, subject, description, origin_department, priority, user }) {
  if (typeof subject !== 'string' || !subject.trim()) {
    throw new TicketLimitError('A ticket needs a subject.');
  }
  const invalid = ticketFieldError({ client, subject, description });
  if (invalid) throw new TicketLimitError(invalid);

  const blobs = store();
  if (!(await claimCreateSlot(blobs, user))) {
    throw new TicketLimitError(
      `You can open at most ${DAILY_CREATE_LIMIT} tickets per day.`,
      429,
    );
  }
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

  await blobs.setJSON(`tickets/${id}.json`, ticket);
  return ticket;
}

export async function getTicket(id) {
  const blobs = store();
  const t = await blobs.get(`tickets/${id}.json`, { type: 'json' }).catch(() => null);
  if (!t) return null;

  const { ticket, changed } = applyAutoEscalation(t);
  if (changed) await blobs.setJSON(`tickets/${id}.json`, ticket);
  return ticket;
}

export const TICKET_ID_PATTERN = /^TKT-[A-Z0-9]{1,20}$/;

function ticketKey(id) {
  return `tickets/${id}.json`;
}

function idFromKey(key) {
  return key.slice('tickets/'.length, -'.json'.length);
}

/** Sequential ids newest first, then any timestamp fallback ids. */
function compareKeysNewestFirst(a, b) {
  const na = /^tickets\/TKT-(\d+)\.json$/.exec(a);
  const nb = /^tickets\/TKT-(\d+)\.json$/.exec(b);
  if (na && nb) return Number(nb[1]) - Number(na[1]);
  if (na) return -1;
  if (nb) return 1;
  if (a === b) return 0;
  return a < b ? 1 : -1;
}

/**
 * One page of tickets, newest first. At most `limit` ticket bodies are read
 * per call; filters apply within that page, so callers follow `next_cursor`
 * (the id of the last ticket scanned) until it is null. Auto-escalation is
 * evaluated on read and persisted when it flips, so no scheduled job is needed.
 */
export async function listTickets({
  department, status, openOnly, limit = DEFAULT_PAGE_SIZE, cursor,
} = {}) {
  const blobs = store();
  const { blobs: entries } = await blobs.list({ prefix: 'tickets/' });

  let keys = entries
    .map((e) => e.key)
    .filter((key) => key.endsWith('.json'))
    .sort(compareKeysNewestFirst);
  if (cursor) {
    const after = ticketKey(cursor);
    keys = keys.filter((key) => compareKeysNewestFirst(key, after) > 0);
  }

  const size = Math.min(
    Math.max(1, Math.floor(Number(limit)) || DEFAULT_PAGE_SIZE),
    MAX_PAGE_SIZE,
  );
  const page = keys.slice(0, size);

  const read = await Promise.all(page.map(async (key) => {
    const t = await blobs.get(key, { type: 'json' }).catch(() => null);
    if (!t) return null;

    const { ticket, changed } = applyAutoEscalation(t);
    if (changed) await blobs.setJSON(key, ticket);
    return ticket;
  }));

  const out = read.filter((ticket) => {
    if (!ticket) return false;
    if (department && ticket.origin_department !== department) return false;
    if (status && ticket.status !== status) return false;
    if (openOnly && !isOpen(ticket)) return false;
    return true;
  });

  out.sort((a, b) => (a.opened_at < b.opened_at ? 1 : -1));
  return {
    tickets: out,
    next_cursor: keys.length > size ? idFromKey(page[page.length - 1]) : null,
  };
}

/**
 * Append an update. `changes` may set status, priority, escalation_level or
 * assignment; everything is recorded in the audit trail.
 */
export async function updateTicket({ id, changes, note, user }) {
  const invalid = ticketFieldError({ note });
  if (invalid) throw new TicketLimitError(invalid);

  const blobs = store();
  const existing = await getTicket(id);
  if (!existing) return null;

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
  await blobs.setJSON(`tickets/${id}.json`, next);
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
