import { makeRng } from './util.js';

// Xero allows at most two active tracking categories per organisation.
const MAX_ACTIVE_CATEGORIES = 2;

/** Each category is tagged independently, so some lines carry one, both or neither. */
function tagLines(rng, categories, share, lines) {
  return lines.map((line) => {
    const tracking = categories.filter(() => rng.next() < share).map((c) => ({ name: c.name, option: rng.pick(c.options) }));
    return tracking.length ? { ...line, tracking } : line;
  });
}

/** Returns the plan with tracking on document lines, unlinked credit-note lines and journals. Own RNG, so other plan data is unchanged. */
export function applyTracking(plan, seed) {
  const categories = plan.org.tracking ?? [];
  if (!categories.length) return plan;
  const rng = makeRng(`${seed}:${plan.org.key}:tracking`);
  const share = plan.org.trackingShare ?? 0.85;
  const invoices = plan.invoices.map((d) => ({ ...d, lines: tagLines(rng, categories, share, d.lines) }));
  const byKey = new Map(invoices.map((d) => [d.key, d]));
  const creditNotes = plan.creditNotes.map((cn) => (cn.against
    ? { ...cn, tracking: byKey.get(cn.against)?.lines[0]?.tracking ?? [] }
    : { ...cn, lines: tagLines(rng, categories, share, cn.lines) }));
  const journals = plan.journals.map((j) => ({ ...j, tracking: tagLines(rng, categories, share, [{}])[0].tracking ?? [] }));
  return { ...plan, invoices, creditNotes, journals };
}

/** Xero line-item field for a planned tracking list (empty object when untagged). */
export const trackingField = (tracking) => (tracking?.length
  ? { Tracking: tracking.map((t) => ({ Name: t.name, Option: t.option })) }
  : {});

/** Creates the org's tracking categories and options that do not exist yet. */
export async function ensureTracking(xero, categories, log) {
  if (!categories?.length) return;
  // Xero matches names case-insensitively; only active categories count towards the limit.
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const existing = (await xero.get('TrackingCategories')).TrackingCategories.filter((e) => e.Status !== 'ARCHIVED');
  const missing = categories.filter((c) => !existing.some((e) => same(e.Name, c.name)));
  if (existing.length + missing.length > MAX_ACTIVE_CATEGORIES) {
    throw new Error(`Xero allows ${MAX_ACTIVE_CATEGORIES} active tracking categories; this org already has: ${existing.map((e) => e.Name).join(', ')}`);
  }
  for (const c of categories) {
    let cat = existing.find((e) => same(e.Name, c.name));
    if (!cat) {
      cat = { ...(await xero.put('TrackingCategories', { Name: c.name })).TrackingCategories[0], Options: [] };
      process.stdout.write(`  created tracking category ${c.name}\n`);
    }
    const have = new Set((cat.Options ?? []).map((o) => o.Name.toLowerCase()));
    const added = c.options.filter((o) => !have.has(o.toLowerCase()));
    for (const option of added) {
      await xero.put(`TrackingCategories/${cat.TrackingCategoryID}/Options`, { Name: option });
    }
    log.data.tracking = [...(log.data.tracking ?? []), { name: c.name, TrackingCategoryID: cat.TrackingCategoryID, added }];
  }
  log.save();
}
