import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHandler } from '../src/index.mjs';
import { toItem } from '../scripts/put-property.mjs';

const ITEMS = {
  'b-house': { id: 'b-house', name: 'B House', type: 'SFH', price: '500000', _meta: { red_flags: ['x'] } },
  'a-condo': { id: 'a-condo', name: 'A Condo', type: 'Condo', price: '400000' },
};

// Fake DocumentClient: Scan returns items in two pages, Get looks up by id.
function fakeDdb() {
  const calls = [];
  return {
    calls,
    async send(cmd) {
      const name = cmd.constructor.name;
      calls.push({ name, input: cmd.input });
      if (name === 'ScanCommand') {
        const all = Object.values(ITEMS).map(({ id, name, type, price }) => ({ id, name, type, price }));
        return cmd.input.ExclusiveStartKey
          ? { Items: all.slice(1) }
          : { Items: all.slice(0, 1), LastEvaluatedKey: { id: all[0].id } };
      }
      if (name === 'GetCommand') return { Item: ITEMS[cmd.input.Key.id] };
      throw new Error(`unexpected ${name}`);
    },
  };
}

const ev = (method, path, passcode = 'right') => ({
  rawPath: path,
  requestContext: { http: { method } },
  headers: passcode == null ? {} : { 'x-passcode': passcode },
});

const setup = () => {
  const ddb = fakeDdb();
  return { ddb, handler: createHandler({ getPasscode: async () => 'right', ddb, table: 'property-analyser' }) };
};
const body = r => JSON.parse(r.body);

test('rejects a missing or wrong passcode without touching DynamoDB', async () => {
  const { ddb, handler } = setup();
  for (const pc of [null, '', 'wrong', 'righ', 'right ']) {
    const r = await handler(ev('GET', '/properties', pc));
    assert.equal(r.statusCode, 401, `passcode ${JSON.stringify(pc)}`);
  }
  assert.equal(ddb.calls.length, 0);
});

test('only GET is allowed', async () => {
  const { ddb, handler } = setup();
  for (const m of ['PUT', 'POST', 'DELETE', 'PATCH']) {
    assert.equal((await handler(ev(m, '/properties/a-condo'))).statusCode, 405);
  }
  assert.equal(ddb.calls.length, 0);
});

test('list follows pagination, returns summaries sorted by name', async () => {
  const { ddb, handler } = setup();
  const r = await handler(ev('GET', '/properties/'));
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.deepEqual(body(r).items.map(i => i.id), ['a-condo', 'b-house']);
  assert.equal(body(r).items[1]._meta, undefined);
  assert.equal(ddb.calls.length, 2);
  assert.equal(ddb.calls[0].input.TableName, 'property-analyser');
});

test('get returns the full item including _meta', async () => {
  const { handler } = setup();
  const r = await handler(ev('GET', '/properties/b-house'));
  assert.equal(r.statusCode, 200);
  assert.deepEqual(body(r), ITEMS['b-house']);
});

test('get: 404 for unknown id, 400 for bad id, 404 for unknown path', async () => {
  const { ddb, handler } = setup();
  assert.equal((await handler(ev('GET', '/properties/nope'))).statusCode, 404);
  assert.equal((await handler(ev('GET', '/properties/..%2Fx'))).statusCode, 400);
  assert.equal((await handler(ev('GET', '/properties/Has%20Space'))).statusCode, 400);
  assert.equal((await handler(ev('GET', '/'))).statusCode, 404);
  assert.equal((await handler(ev('GET', '/properties/a/b'))).statusCode, 404);
  assert.equal(ddb.calls.length, 1); // only the valid unknown id reached DynamoDB
});

test('DynamoDB errors become a generic 500', async () => {
  const handler = createHandler({
    getPasscode: async () => 'right', table: 't',
    ddb: { send: async () => { throw new Error('AccessDenied: arn:aws:...'); } },
  });
  const orig = console.error; console.error = () => {};
  try {
    const r = await handler(ev('GET', '/properties'));
    assert.equal(r.statusCode, 500);
    assert.doesNotMatch(r.body, /arn:aws/);
  } finally { console.error = orig; }
});

test('put-property: real data files validate and keep _meta', () => {
  for (const f of ['bothell-sfh-103rd', 'sixty-01-redmond-condo']) {
    const path = new URL(`../../data/${f}.json`, import.meta.url).pathname;
    const { item, errors } = toItem(path, JSON.parse(readFileSync(path, 'utf8')));
    assert.equal(errors, undefined, `${f}: ${errors}`);
    assert.equal(item.id, f);
    assert.ok(item._meta?.red_flags?.length, `${f} keeps red flags`);
  }
});

test('put-property: rejects numbers, unknown fields and bad file names', () => {
  const ok = JSON.parse(readFileSync(new URL('../../data/bothell-sfh-103rd.json', import.meta.url), 'utf8'));
  assert.match(toItem('x.json', { ...ok, price: 799950 }).errors.join(), /"price" must be a string/);
  assert.match(toItem('x.json', { ...ok, extra: '1' }).errors.join(), /unknown field "extra"/);
  const { rent_mo, ...noRent } = ok;
  assert.match(toItem('x.json', noRent).errors.join(), /missing field "rent_mo"/);
  assert.match(toItem('My House.json', ok).errors.join(), /not a valid id/);
  assert.match(toItem('x.json', [ok]).errors.join(), /one JSON object/);
});
