#!/usr/bin/env node
// Upload property JSON files to DynamoDB using your local AWS credentials.
//   node scripts/put-property.mjs ../data/bothell-sfh-103rd.json [more.json ...]
//   --dry-run          validate and print what would be written, write nothing
//   --version=<v>      version to write (default: a "version" field in the file,
//                      else the current UTC time, e.g. 2026-12-29T00:00:00.000Z)
// The item id is the file name without .json. Each upload adds a new version unless
// the same version is given again, which overwrites that one.

import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION_RE, timestampVersion } from '../src/versions.mjs';

const TABLE = process.env.TABLE_NAME || 'property-analyser';
const REGION = process.env.AWS_REGION || 'us-east-1';
const ID_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;
const MAX_BYTES = 50_000;

const here = dirname(fileURLToPath(import.meta.url));
const template = JSON.parse(readFileSync(join(here, '../../data/_template.json'), 'utf8'));
const FIELDS = Object.keys(template).filter(k => k !== '_meta');

export function toItem(file, data, version) {
  const id = basename(file, '.json').toLowerCase();
  const errors = [];
  if (!ID_RE.test(id)) errors.push(`file name "${id}" is not a valid id (a-z, 0-9, -)`);
  if (data == null || typeof data !== 'object' || Array.isArray(data)) {
    return { errors: ['expected one JSON object per file'] };
  }
  for (const k of Object.keys(data)) {
    if (!['_meta', 'id', 'version'].includes(k) && !FIELDS.includes(k)) errors.push(`unknown field "${k}"`);
  }
  const v = String(version ?? data.version ?? '');
  if (!VERSION_RE.test(v)) errors.push(`version "${v}" is not valid (letters, digits and . _ : + -, max 64)`);
  const item = { id, version: v };
  for (const k of FIELDS) {
    const v = data[k];
    if (v == null) { errors.push(`missing field "${k}"`); continue; }
    if (typeof v !== 'string') { errors.push(`"${k}" must be a string, got ${typeof v}`); continue; }
    item[k] = v;
  }
  if (data._meta != null) {
    if (typeof data._meta !== 'object' || Array.isArray(data._meta)) errors.push('"_meta" must be an object');
    else item._meta = data._meta;
  }
  if (Buffer.byteLength(JSON.stringify(item)) > MAX_BYTES) errors.push(`item is over ${MAX_BYTES} bytes`);
  return errors.length ? { errors } : { item };
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const vArg = args.find(a => a.startsWith('--version='))?.slice('--version='.length);
  const runVersion = timestampVersion(); // same for every file in this run
  const files = args.filter(a => !a.startsWith('--') && !basename(a).startsWith('_'));
  if (!files.length) {
    console.error('usage: node scripts/put-property.mjs [--dry-run] [--version=<v>] file.json [...]');
    process.exit(2);
  }

  const items = [];
  let bad = 0;
  for (const f of files) {
    let data;
    try { data = JSON.parse(readFileSync(f, 'utf8')); }
    catch (e) { console.error(`✗ ${f}: ${e.message}`); bad++; continue; }
    const { item, errors } = toItem(f, data, vArg ?? (data?.version != null ? undefined : runVersion));
    if (errors) { console.error(`✗ ${f}:\n  - ${errors.join('\n  - ')}`); bad++; continue; }
    items.push(item);
  }
  if (bad) { console.error(`\n${bad} file(s) failed validation; nothing written.`); process.exit(1); }

  if (dryRun) {
    for (const it of items) console.log(`would write ${it.id} @ ${it.version}  (${it.name})`);
    return;
  }

  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient, PutCommand } = await import('@aws-sdk/lib-dynamodb');
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));
  for (const it of items) {
    await ddb.send(new PutCommand({ TableName: TABLE, Item: it }));
    console.log(`✓ wrote ${it.id} @ ${it.version}  (${it.name})`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(e.message || e); process.exit(1); });
}
