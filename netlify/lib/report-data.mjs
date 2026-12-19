/**
 * Size and type limits for submitted report data.
 *
 * Every saved report is downloaded again whenever someone opens that
 * department's history, and the blobs share one site-wide store, so the
 * values a submitter can write must stay small.
 */

/** Longest string accepted per field type, in characters. */
export const FIELD_MAX_CHARS = {
  longtext: 4000,
  text: 500,
  date: 32,
  currency: 64,
  number: 64,
  percent: 64,
};

/** Largest serialized `data` object a single report may store, in bytes. */
export const MAX_REPORT_BYTES = 16 * 1024;

export function reportDataBytes(data) {
  return Buffer.byteLength(JSON.stringify(data ?? {}));
}

/**
 * Keep only the schema's fields and check each value's type and size.
 * Returns `{ data }` on success or `{ error }` with a message for the user.
 */
export function cleanReportData(dept, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { error: 'Missing report data.' };
  }

  const byKey = new Map(dept.fields.map((f) => [f.key, f]));
  const clean = {};
  for (const [k, v] of Object.entries(data)) {
    const field = byKey.get(k);
    if (!field) continue;

    if (v === null || (typeof v === 'number' && Number.isFinite(v))) {
      clean[k] = v;
    } else if (typeof v === 'string') {
      const max = FIELD_MAX_CHARS[field.type] ?? FIELD_MAX_CHARS.text;
      if (v.length > max) {
        return { error: `${field.label} is too long (max ${max.toLocaleString('en-US')} characters).` };
      }
      clean[k] = v;
    } else {
      return { error: `${field.label} has an invalid value.` };
    }
  }

  if (reportDataBytes(clean) > MAX_REPORT_BYTES) {
    return { error: 'This report is too large. Please shorten the text fields.' };
  }

  return { data: clean };
}
