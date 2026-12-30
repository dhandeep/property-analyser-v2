import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// index.mjs wires the real verifier at load and refuses to start without a client ID
process.env.GOOGLE_CLIENT_ID = '1-test.apps.googleusercontent.com';
const { createHandler } = await import('../src/index.mjs');
import { AuthError } from '../src/google-auth.mjs';
import { toItem } from '../scripts/put-property.mjs';

// b-house has versions "2", "9" and "10": DynamoDB's byte order would call "9" the
// highest; the API must pick "10". The price changes between versions.
const ROWS = [
  { id: 'b-house', version: '2',  name: 'B House', type: 'SFH', price: '480000' },
  { id: 'b-house', version: '10', name: 'B House', type: 'SFH', price: '500000', _meta: { red_flags: ['x'] } },
  { id: 'a-condo', version: '2026-12-30T18:05:12Z', name: 'A Condo', type: 'Condo', price: '400000' },
  { id: 'b-house', version: '9',  name: 'B House (old)', type: 'SFH', price: '490000' },
];
const pick = (r, { ProjectionExpression: proj, ExpressionAttributeNames: names }) => proj ? Object.fromEntries(
  Object.entries(r).filter(([k]) => proj.split(',').map(x => x.trim()).some(p => (names?.[p] ?? p) === k))) : r;

// Fake DocumentClient. Scan and Query both return two pages to exercise pagination.
function fakeDdb() {
  const calls = [];
  const paged = (rows, input) => input.ExclusiveStartKey
    ? { Items: rows.slice(1) }
    : rows.length > 1 ? { Items: rows.slice(0, 1), LastEvaluatedKey: { id: rows[0].id, version: rows[0].version } } : { Items: rows };
  return {
    calls,
    async send(cmd) {
      const name = cmd.constructor.name, input = cmd.input;
      calls.push({ name, input });
      if (name === 'ScanCommand') return paged(ROWS.map(r => pick(r, input)), input);
      if (name === 'QueryCommand') {
        const id = input.ExpressionAttributeValues[':id'];
        return paged(ROWS.filter(r => r.id === id).map(r => pick(r, input)), input);
      }
      if (name === 'GetCommand') return { Item: ROWS.find(r => r.id === input.Key.id && r.version === input.Key.version) };
      throw new Error(`unexpected ${name}`);
    },
  };
}

const ev = (method, path, auth = 'Bearer good', query) => ({
  rawPath: path,
  queryStringParameters: query,
  requestContext: { http: { method } },
  headers: auth == null ? {} : { authorization: auth },
});

// Token checks are tested in google-auth.test.mjs; here only the outcome matters.
const authorize = async a => {
  if (a === 'Bearer good') return { email: 'me@example.com' };
  if (a === 'Bearer other-user') throw new AuthError(403, 'account not allowed');
  if (a === 'Bearer boom') throw new Error('JWKS fetch failed');
  throw new AuthError(401, 'bad token');
};
const setup = () => {
  const ddb = fakeDdb();
  return { ddb, handler: createHandler({ authorize, ddb, table: 'property-analyser' }) };
};
const body = r => JSON.parse(r.body);

test('rejects bad tokens (401) and other accounts (403) without touching DynamoDB', async () => {
  const { ddb, handler } = setup();
  for (const a of [null, '', 'Bearer bad']) {
    const r = await handler(ev('GET', '/properties', a));
    assert.equal(r.statusCode, 401, `auth ${JSON.stringify(a)}`);
  }
  const r = await handler(ev('GET', '/properties', 'Bearer other-user'));
  assert.equal(r.statusCode, 403);
  assert.deepEqual(JSON.parse(r.body), { error: 'forbidden' });
  assert.equal(ddb.calls.length, 0);
});

test('an auth failure that is not a bad token is a 500, not a 401', async () => {
  const { ddb, handler } = setup();
  const orig = console.error; console.error = () => {};
  try { assert.equal((await handler(ev('GET', '/properties', 'Bearer boom'))).statusCode, 500); }
  finally { console.error = orig; }
  assert.equal(ddb.calls.length, 0);
});

test('only GET is allowed', async () => {
  const { ddb, handler } = setup();
  for (const m of ['PUT', 'POST', 'DELETE', 'PATCH']) {
    assert.equal((await handler(ev(m, '/properties/a-condo'))).statusCode, 405);
  }
  assert.equal(ddb.calls.length, 0);
});

test('list: one entry per id, from its highest version, versions newest first', async () => {
  const { ddb, handler } = setup();
  const r = await handler(ev('GET', '/properties/'));
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['cache-control'], 'no-store');
  const core = ({ id, name, type, price, version, versions }) => ({ id, name, type, price, version, versions });
  assert.deepEqual(body(r).items.map(core), [
    { id: 'a-condo', name: 'A Condo', type: 'Condo', price: '400000',
      version: '2026-12-30T18:05:12Z', versions: ['2026-12-30T18:05:12Z'] },
    { id: 'b-house', name: 'B House', type: 'SFH', price: '500000', version: '10', versions: ['10', '9', '2'] },
  ]);
  assert.ok(ddb.calls.length > 1, 'followed pagination');
  assert.equal(ddb.calls[0].input.TableName, 'property-analyser');
});

test('get without a version returns the highest (numeric-aware), including _meta', async () => {
  const { ddb, handler } = setup();
  const r = await handler(ev('GET', '/properties/b-house'));
  assert.equal(r.statusCode, 200);
  assert.deepEqual(body(r), ROWS[1]);
  assert.deepEqual(ddb.calls.at(-1).input.Key, { id: 'b-house', version: '10' });
});

test('get with ?version returns that version', async () => {
  const { handler } = setup();
  const r = await handler(ev('GET', '/properties/b-house', undefined, { version: '9' }));
  assert.equal(r.statusCode, 200);
  assert.equal(body(r).name, 'B House (old)');
  assert.equal((await handler(ev('GET', '/properties/b-house', undefined, { version: '3' }))).statusCode, 404);
  for (const bad of ['', ' 1', '../x', 'a'.repeat(65), 'v1;drop']) {
    assert.equal((await handler(ev('GET', '/properties/b-house', undefined, { version: bad }))).statusCode, 400, bad);
  }
});

test('get: 404 for unknown id, 400 for bad id, 404 for unknown path', async () => {
  const { ddb, handler } = setup();
  assert.equal((await handler(ev('GET', '/properties/nope'))).statusCode, 404);
  assert.equal((await handler(ev('GET', '/properties/..%2Fx'))).statusCode, 400);
  assert.equal((await handler(ev('GET', '/properties/Has%20Space'))).statusCode, 400);
  assert.equal((await handler(ev('GET', '/'))).statusCode, 404);
  assert.equal((await handler(ev('GET', '/properties/a/b'))).statusCode, 404);
  assert.deepEqual(ddb.calls.map(c => c.name), ['QueryCommand']); // only the valid unknown id reached DynamoDB
});

test('DynamoDB errors become a generic 500', async () => {
  const handler = createHandler({
    authorize, table: 't',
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
    const { item, errors } = toItem(path, JSON.parse(readFileSync(path, 'utf8')), '2026-12-30T18:05:12Z');
    assert.equal(errors, undefined, `${f}: ${errors}`);
    assert.equal(item.id, f);
    assert.equal(item.version, '2026-12-30T18:05:12Z');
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

test('put-property: version from the argument, else the file, and validated', () => {
  const ok = JSON.parse(readFileSync(new URL('../../data/bothell-sfh-103rd.json', import.meta.url), 'utf8'));
  assert.equal(toItem('x.json', ok, 'v3').item.version, 'v3');
  assert.equal(toItem('x.json', { ...ok, version: '7' }).item.version, '7');
  assert.equal(toItem('x.json', { ...ok, version: '7' }, 'v3').item.version, 'v3');
  assert.match(toItem('x.json', ok).errors.join(), /version "" is not valid/);
  assert.match(toItem('x.json', ok, 'has space').errors.join(), /is not valid/);
});
