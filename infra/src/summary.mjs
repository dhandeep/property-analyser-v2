// One list row per property, built from its latest version. Schema version 2 groups are
// optional: a missing group gives null, never 0.

export const INPUTS = ['name', 'type', 'price', 'arv', 'closing', 'reno', 'hoa_mo', 'yr_built', 'sqft', 'beds',
  'baths', 'dp_pct', 'ir_pct', 'term', 'rent_mo', 'other_mo', 'vac_pct', 'ptax', 'ins', 'mgmt_pct', 'rep_pct',
  'capex_pct', 'landscape', 'other_exp', 'appx_pct', 'hold', 'sell_cost_pct', 'rent_grow_pct', 'exit_cap_pct'];
export const LIST_ATTRS = ['id', 'version', ...INPUTS, '_meta', 'status', 'price_history', 'risk', 'tax', 'location', 'decision'];

// First asking price of the most recent listing (not of an earlier sale's listing)
export function firstListPrice(history) {
  if (!Array.isArray(history)) return null;
  const newestFirst = [...history].sort((a, b) => String(b.date).localeCompare(String(a.date)));
  let started = false, first = null;
  for (const e of newestFirst) {
    if (e.event === 'sold' || e.event === 'removed') { if (started) break; continue; }
    started = true;
    if (e.event === 'listed' && e.price != null) first = e.price;
  }
  return first;
}

export function summarize(item, versions) {
  const risks = item.risk ? Object.values(item.risk) : null;
  const count = s => risks && risks.filter(r => r?.status === s).length;
  const m = item._meta || {};
  return {
    id: item.id, name: item.name, type: item.type, price: item.price, version: item.version, versions,
    inputs: Object.fromEntries(INPUTS.filter(k => item[k] != null).map(k => [k, item[k]])),
    status: item.status ?? null,
    // Records older than schema version 2 keep their status as text in _meta
    _meta: Object.fromEntries(['status', 'status_checked', 'sold_price', 'sold_date']
      .filter(k => m[k] != null).map(k => [k, m[k]])),
    first_list_price: firstListPrice(item.price_history),
    risks_flagged: count('flagged'),
    risks_not_checked: count('not_checked'),
    // null past due = not checked; tax_researched false = no tax group at all
    tax_researched: item.tax != null,
    tax_past_due: item.tax?.past_due ?? null,
    city: item.location?.city ?? null,
    decision: item.decision?.state ?? null,
  };
}
