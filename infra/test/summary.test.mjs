import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LIST_ATTRS, firstListPrice, summarize } from '../src/summary.mjs';
import { toItem, toRecords } from '../scripts/put-property.mjs';
import { readFileSync } from 'node:fs';

const ev = (date, event, price) => ({ date, event, price });

test('first list price comes from the latest listing only', () => {
  assert.equal(firstListPrice([ev('2026-11-15', 'price_change', 950), ev('2026-10-10', 'listed', 1100),
    ev('2016-06-14', 'sold', 590), ev('2016-05-01', 'listed', 600)]), 1100);
  assert.equal(firstListPrice([ev('2026-10-31', 'removed', null), ev('2026-10-13', 'price_change', 949),
    ev('2026-09-10', 'listed', 969), ev('2019-03-07', 'sold', 589)]), 969);
  assert.equal(firstListPrice([ev('2005-07-01', 'sold', 225)]), null);
  assert.equal(firstListPrice([]), null);
  assert.equal(firstListPrice(undefined), null);
});

test('missing research groups are null, not 0', () => {
  const s = summarize({ id: 'a', version: '1', name: 'A', price: '1', _meta: { status: 'Sold', source: 'x' } }, ['1']);
  assert.equal(s.status, null);
  assert.equal(s.risks_flagged, null);
  assert.equal(s.first_list_price, null);
  assert.deepEqual(s._meta, { status: 'Sold' });
});

test('counts flagged and unchecked risks separately', () => {
  const s = summarize({ id: 'a', version: '1', risk: { flood: { status: 'clear' }, noise: { status: 'flagged' },
    permits: { status: 'not_checked' }, erosion: { status: 'not_checked' } } }, ['1']);
  assert.equal(s.risks_flagged, 1);
  assert.equal(s.risks_not_checked, 2);
});

test('unpaid tax: owed, paid up, not checked and not researched all differ', () => {
  const tax = t => { const s = summarize({ id: 'a', version: '1', ...t }, ['1']); return [s.tax_researched, s.tax_past_due]; };
  assert.deepEqual(tax({ tax: { past_due: 28357.45 } }), [true, 28357.45]);
  assert.deepEqual(tax({ tax: { past_due: 0 } }), [true, 0]);
  assert.deepEqual(tax({ tax: { past_due: null } }), [true, null]);
  assert.deepEqual(tax({ tax: { annual_bill: 5 } }), [true, null]);
  assert.deepEqual(tax({}), [false, null]);
  assert.ok(LIST_ATTRS.includes('tax'));
});

test('the rest of the tax group is not returned', () => {
  const s = summarize({ id: 'a', version: '1', tax: { past_due: 0, history: [{ tax_year: 2026 }], note: 'x' } }, ['1']);
  assert.equal('tax' in s, false);
  assert.doesNotMatch(JSON.stringify(s), /tax_year/);
});

const base = Object.fromEntries(Object.entries(
  JSON.parse(readFileSync(new URL('../../data/_template.json', import.meta.url)))).filter(([k]) => k !== '_meta'));

test('upload keeps version 2 groups and rejects the wrong shape', () => {
  const ok = toItem('a.json', { ...base, schema_version: '2', tax: { past_due: null }, comps: [] }, '1');
  assert.equal(ok.errors, undefined);
  assert.deepEqual([ok.item.schema_version, ok.item.tax, ok.item.comps], ['2', { past_due: null }, []]);
  assert.match(toItem('a.json', { ...base, comps: {} }, '1').errors.join(), /"comps" must be a list/);
  assert.match(toItem('a.json', { ...base, tax: [] }, '1').errors.join(), /"tax" must be an object/);
  const land = { ownership: 'own_lot', yard: { usable_sqft: null } }, size = { above_grade_sqft: 1650 };
  assert.deepEqual([toItem('a.json', { ...base, size, land }, '1').item.size, toItem('a.json', { ...base, size, land }, '1').item.land], [size, land]);
  assert.match(toItem('a.json', { ...base, land: [] }, '1').errors.join(), /"land" must be an object/);
  assert.match(toItem('a.json', { ...base, nope: 1 }, '1').errors.join(), /unknown field "nope"/);
});

test('an export yields one record per item, named by its own id', () => {
  const recs = toRecords('export.json', { 'property-analyser': [{ PutRequest: { Item: { id: 'x-1' } } }] }, i => i);
  assert.deepEqual(recs, [{ file: 'x-1.json', data: { id: 'x-1' } }]);
  assert.equal(toRecords('b.json', base).length, 1);
});
