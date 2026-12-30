# Cloud loading (read-only)

The site can load saved properties from the `property-analyser` DynamoDB table
(us-east-1): partition key `id`, sort key `version`, both strings. Each property can have
several versions; the site shows the highest by default and lets you pick another.
The site never writes. Properties are uploaded from your own machine with your AWS
credentials, using `scripts/put-property.mjs`.

```
browser ──"Sign in with Google"──▶ Google ──ID token (≈1 h)──▶ browser (memory only)
browser ──GET + Authorization: Bearer <token>──▶ Lambda function URL ──GetItem/Scan──▶ DynamoDB
                                                      │
                                                      ├── checks the token against Google's public keys
                                                      └── reads the allowed emails from SSM
```

| Piece | Where |
|---|---|
| Lambda (Node 22, no dependencies) | `src/index.mjs` |
| Google token check | `src/google-auth.mjs` |
| SAM template | `template.yaml` |
| Upload script | `scripts/put-property.mjs` |
| Version ordering | `src/versions.mjs` |
| List rows | `src/summary.mjs` |
| Tests | `test/*.test.mjs` (`npm test`) |

**API.**

| Request | Returns |
|---|---|
| `GET /properties` | `{items:[…]}`: one entry per property, from its highest version, with its inputs, status, first list price, risk counts, unpaid tax (`tax_past_due`: 0 = paid up, null = not checked; `tax_researched` false = not researched) and decision (`src/summary.mjs`); `versions` is newest first |
| `GET /properties/{id}` | The full item (with `_meta`) at the highest version |
| `GET /properties/{id}?version=<v>` | That version |

Anything else returns 404 or 405.

**Which version is "highest".** Digit runs compare as numbers, so `2 < 10`, `v2 < v10`,
`1.9 < 1.10`, and ISO timestamps order by time. (DynamoDB's own sort-key order is byte by
byte, where `"10" < "9"`, so the Lambda picks the highest itself.) Uploads default to a UTC
timestamp in the same format as `2026-12-29T00:00:00.000Z`, which always sorts correctly.

**Sign-in.** Every request needs `Authorization: Bearer <Google ID token>`. The Lambda
checks the token's signature against Google's published keys, that it was issued by Google
for this site's client ID, that it hasn't expired, and that the email is verified and on
the allowlist. A bad or expired token returns 401; a valid token for an account not on the
list returns 403. Either way DynamoDB is never touched. The site keeps the token in memory
only, so nothing long-lived is stored in the browser.

**Limits.** CORS allows only `https://property.dhanjas.com`, and only GET. The IAM role
can only `GetItem`/`Scan` this one table and read the allowed-emails parameter. At most 5 copies
of the Lambda run at once. An optional AWS Budgets email alert warns when monthly
cost passes $4 (80% of $5).

## Deploy (from your Mac)

Prerequisites: `brew install awscli aws-sam-cli node@22`, and an AWS login that works
(`aws sts get-caller-identity` succeeds).

### 0. Google OAuth client (once, in a browser; free)

In [Google Cloud Console](https://console.cloud.google.com/):
1. Create a project, for example `property-analyser`. No billing account is needed.
2. **APIs & Services → OAuth consent screen**: user type **External**, app name
   `Property Analyser`, your email as support and developer contact. Scopes: none beyond
   the defaults (`openid`, `email`, `profile` need no Google review). Leave it in
   **Testing** and add your Google account under **Test users**. That way only listed
   test users can even get a token.
3. **APIs & Services → Credentials → Create credentials → OAuth client ID**: type
   **Web application**. Authorized JavaScript origins: `https://property.dhanjas.com`
   (add `http://localhost:8000` to test locally). No redirect URIs are needed.
4. Copy the **Client ID** (`…apps.googleusercontent.com`). It's public. There's no
   client secret in this setup.

```bash
cd property-analyser-v2 && git pull
export AWS_REGION=us-east-1

# 1. The table: id (partition) + version (sort). A table's key can't be changed in
#    place, so if it exists with only "id", delete it and recreate it like this:
#      aws dynamodb create-table --table-name property-analyser \
#        --attribute-definitions AttributeName=id,AttributeType=S AttributeName=version,AttributeType=S \
#        --key-schema AttributeName=id,KeyType=HASH AttributeName=version,KeyType=RANGE \
#        --billing-mode PAY_PER_REQUEST
#      aws dynamodb wait table-exists --table-name property-analyser
#    Then point-in-time recovery (restore any second, last 35 days):
aws dynamodb update-continuous-backups --table-name property-analyser \
  --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true
aws dynamodb describe-continuous-backups --table-name property-analyser \
  --query 'ContinuousBackupsDescription.PointInTimeRecoveryDescription.PointInTimeRecoveryStatus'
# → "ENABLED"

# 2. Who may sign in: comma-separated Google accounts, kept in SSM (not in the repo)
aws ssm put-parameter --name /property-analyser/allowed-emails --type String \
  --value "you@gmail.com"

# 3. Build and deploy the Lambda
cd infra
sam build
sam deploy --guided
#   Stack Name: property-analyser-api      Region: us-east-1
#   Parameter GoogleClientId: <client ID from step 0>
#   Parameter AlertEmail: <your email>     (blank = no budget alert)
#   other parameters: press Enter for the defaults
#   "ApiFunction Function Url has no authentication. Is this okay?" → y
#     (the Google token check inside the Lambda is the auth)
#   Save arguments to configuration file → Y   (samconfig.toml is git-ignored)
# Copy the ApiUrl output.
```

If the deploy fails with *"Specified ReservedConcurrentExecutions … decreases account's
UnreservedConcurrentExecution below its minimum"*, your account's concurrency quota is
low. Re-run with `sam deploy --parameter-overrides ReservedConcurrency=0`.

### 4. Check it

```bash
URL=<ApiUrl, no trailing slash>
curl -s -o /dev/null -w '%{http_code}\n' "$URL/properties"                          # 401
curl -s -o /dev/null -w '%{http_code}\n' -H 'Authorization: Bearer a.b.c' "$URL/properties"  # 401
curl -si -X OPTIONS "$URL/properties" \
  -H 'Origin: https://property.dhanjas.com' \
  -H 'Access-Control-Request-Method: GET' \
  -H 'Access-Control-Request-Headers: authorization' | grep -i access-control
```

### 5. Upload properties

```bash
npm ci
node scripts/put-property.mjs --dry-run ../data/*.json   # validate only
node scripts/put-property.mjs ../data/*.json             # write (skips _template.json)
node scripts/put-property.mjs --version=v2 ../data/bothell-sfh-103rd.json   # name the version
```

The item `id` is the file name without `.json`. The version is `--version=…` if given,
else a `"version"` field in the file, else the current UTC time (the same for every file in
one run). So a plain re-upload adds a new version and keeps the old ones. A version that
already exists is skipped, never overwritten.
Each file must match `data/_template.json`: the same fields, all strings, plus an optional
`_meta` object, `version`, and the schema version 2 research groups. A `re_properties_*.json`
export (`batch-write-item` format) works too; each record keeps its own `id` and `version`.

### 6. Turn it on in the site

In `index.html`, set both constants and push to `main`:

```js
const CLOUD_API = '<ApiUrl>';
const GOOGLE_CLIENT_ID = '<client ID>';
```

A **☁ Load from cloud** button appears in the header. The first time, it shows
**Sign in with Google**; after that, Google usually signs you in silently. A signed-in
session lasts about an hour and ends when you reload the page.

## Changing who can sign in

```bash
aws ssm put-parameter --name /property-analyser/allowed-emails --type String --overwrite \
  --value "you@gmail.com,partner@gmail.com"
```

Takes effect within 5 minutes; the Lambda re-reads the list on that schedule. With the
consent screen in Testing mode, also add the account under **Test users** in Google
Cloud Console.
