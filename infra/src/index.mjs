// Read-only API for the property-analyser DynamoDB table.
//   GET /properties       → [{id, name, type, price}, ...]
//   GET /properties/{id}  → full item
// Every request needs an x-passcode header matching the SSM SecureString
// named by PASSCODE_PARAM. CORS is handled by the function URL config.

import { createHash, timingSafeEqual } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';

const ID_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;

const json = (statusCode, body) => ({
  statusCode,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: JSON.stringify(body),
});

// Compare SHA-256 digests so lengths always match and timing doesn't leak.
const sameSecret = (a, b) => {
  const h = s => createHash('sha256').update(String(s)).digest();
  return timingSafeEqual(h(a), h(b));
};

export function createHandler({ getPasscode, ddb, table }) {
  return async event => {
    const method = event.requestContext?.http?.method;
    const path = (event.rawPath || '/').replace(/\/+$/, '') || '/';

    if (method !== 'GET') return json(405, { error: 'method not allowed' });

    const given = event.headers?.['x-passcode'];
    if (!given || !sameSecret(given, await getPasscode())) {
      return json(401, { error: 'unauthorized' });
    }

    try {
      if (path === '/properties') {
        const items = [];
        let ExclusiveStartKey;
        do {
          const out = await ddb.send(new ScanCommand({
            TableName: table,
            ProjectionExpression: 'id, #n, #t, price',
            ExpressionAttributeNames: { '#n': 'name', '#t': 'type' },
            ExclusiveStartKey,
          }));
          items.push(...(out.Items || []));
          ExclusiveStartKey = out.LastEvaluatedKey;
        } while (ExclusiveStartKey);
        items.sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
        return json(200, { items });
      }

      const m = path.match(/^\/properties\/([^/]+)$/);
      if (m) {
        const id = decodeURIComponent(m[1]);
        if (!ID_RE.test(id)) return json(400, { error: 'invalid id' });
        const out = await ddb.send(new GetCommand({ TableName: table, Key: { id } }));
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

// ── Lambda wiring ────────────────────────────────────────────────────────────
const ssm = new SSMClient({});
let passcode; // cached for the life of the container
const getPasscode = async () => {
  if (passcode == null) {
    const out = await ssm.send(new GetParameterCommand({
      Name: process.env.PASSCODE_PARAM, WithDecryption: true,
    }));
    passcode = out.Parameter.Value;
  }
  return passcode;
};

export const handler = createHandler({
  getPasscode,
  ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
  table: process.env.TABLE_NAME,
});
