// Read-only API for the property-analyser DynamoDB table
// (partition key "id", sort key "version", both strings).
//   GET /properties                     → {items:[...]}, see summary.mjs for the fields
//                                           one entry per id; version = highest, versions newest first
//   GET /properties/{id}                → full item, highest version
//   GET /properties/{id}?version=<v>    → full item, that version
// Every request needs "Authorization: Bearer <Google ID token>" for an email
// listed in the SSM parameter ALLOWED_EMAILS_PARAM (comma-separated).
// CORS is handled by the function URL config.

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { AuthError, createVerifier, googleJwks } from './google-auth.mjs';
import { VERSION_RE, newestFirst } from './versions.mjs';
import { LIST_ATTRS, summarize } from './summary.mjs';

const ID_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;

const json = (statusCode, body) => ({
  statusCode,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: JSON.stringify(body),
});

export function createHandler({ authorize, ddb, table }) {
  return async event => {
    const method = event.requestContext?.http?.method;
    const path = (event.rawPath || '/').replace(/\/+$/, '') || '/';

    if (method !== 'GET') return json(405, { error: 'method not allowed' });

    try {
      await authorize(event.headers?.authorization);
    } catch (err) {
      if (err instanceof AuthError) return json(err.status, { error: err.status === 403 ? 'forbidden' : 'unauthorized' });
      console.error(err);
      return json(500, { error: 'internal error' });
    }

    try {
      if (path === '/properties') {
        const rows = await readAll(ddb, ScanCommand, {
          TableName: table,
          // Aliased because several names are reserved words in DynamoDB
          ProjectionExpression: LIST_ATTRS.map((_, i) => `#a${i}`).join(', '),
          ExpressionAttributeNames: Object.fromEntries(LIST_ATTRS.map((k, i) => [`#a${i}`, k])),
        });
        const byId = new Map();
        for (const r of rows) byId.set(r.id, [...(byId.get(r.id) || []), r]);
        const items = [...byId.values()].map(group => {
          const versions = newestFirst(group.map(r => r.version));
          const latest = group.find(r => r.version === versions[0]);
          return summarize(latest, versions);
        });
        items.sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
        return json(200, { items });
      }

      const m = path.match(/^\/properties\/([^/]+)$/);
      if (m) {
        const id = decodeURIComponent(m[1]);
        if (!ID_RE.test(id)) return json(400, { error: 'invalid id' });
        let version = event.queryStringParameters?.version;
        if (version != null && !VERSION_RE.test(version)) return json(400, { error: 'invalid version' });
        if (version == null) {
          const rows = await readAll(ddb, QueryCommand, {
            TableName: table,
            KeyConditionExpression: '#id = :id',
            ProjectionExpression: '#v',
            ExpressionAttributeNames: { '#id': 'id', '#v': 'version' },
            ExpressionAttributeValues: { ':id': id },
          });
          if (!rows.length) return json(404, { error: 'not found' });
          version = newestFirst(rows.map(r => r.version))[0];
        }
        const out = await ddb.send(new GetCommand({ TableName: table, Key: { id, version } }));
        if (!out.Item) return json(404, { error: 'not found' });
        return json(200, out.Item);
      }

      return json(404, { error: 'not found' });
    } catch (err) {
      console.error(err);
      return json(500, { error: 'internal error' });
    }
  };
}

// Follow LastEvaluatedKey until every page is read
async function readAll(ddb, Command, input) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const out = await ddb.send(new Command({ ...input, ExclusiveStartKey }));
    items.push(...(out.Items || []));
    ExclusiveStartKey = out.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

// ── Lambda wiring ────────────────────────────────────────────────────────────
const ssm = new SSMClient({});
let allowed = null, allowedAt = 0; // re-read every 5 minutes so list edits apply quickly
const getAllowedEmails = async () => {
  if (!allowed || Date.now() - allowedAt > 300_000) {
    const out = await ssm.send(new GetParameterCommand({ Name: process.env.ALLOWED_EMAILS_PARAM }));
    allowed = out.Parameter.Value.split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
    allowedAt = Date.now();
  }
  return allowed;
};

export const handler = createHandler({
  authorize: createVerifier({
    clientId: process.env.GOOGLE_CLIENT_ID,
    getAllowedEmails,
    getJwks: googleJwks(),
  }),
  ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
  table: process.env.TABLE_NAME,
});
