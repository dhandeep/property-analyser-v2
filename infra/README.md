# Cloud loading (read-only)

The site can load saved properties from the `property-analyser` DynamoDB table
(us-east-1). The site never writes. Properties are uploaded from your own machine
with your AWS credentials, using `scripts/put-property.mjs`.

```
browser ──GET + x-passcode──▶ Lambda function URL ──GetItem/Scan──▶ DynamoDB
                                     │
                                     └── reads passcode from SSM (SecureString)
```

| Piece | Where |
|---|---|
| Lambda (Node 22, no dependencies) | `src/index.mjs` |
| SAM template | `template.yaml` |
| Upload script | `scripts/put-property.mjs` |
| Tests | `test/handler.test.mjs` (`npm test`) |

**API.** `GET /properties` returns `{items:[{id,name,type,price}]}`. `GET /properties/{id}`
returns the full item, including `_meta`. Anything else returns 404 or 405. A missing or
wrong `x-passcode` header returns 401 before DynamoDB is touched.

**Limits.** CORS allows only `https://property.dhanjas.com`, and only GET. The IAM role
can only `GetItem`/`Scan` this one table and read the passcode parameter. At most 5 copies
of the Lambda run at once. An optional AWS Budgets email alert warns when monthly
cost passes $4 (80% of $5).

## Deploy (from your Mac)

Prerequisites: `brew install awscli aws-sam-cli node@22`, and an AWS login that works
(`aws sts get-caller-identity` succeeds).

```bash
cd property-analyser-v2 && git pull
export AWS_REGION=us-east-1

# 1. Point-in-time recovery on the existing table (restore any second, last 35 days)
aws dynamodb update-continuous-backups --table-name property-analyser \
  --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true
aws dynamodb describe-continuous-backups --table-name property-analyser \
  --query 'ContinuousBackupsDescription.PointInTimeRecoveryDescription.PointInTimeRecoveryStatus'
# → "ENABLED"

# 2. Passcode: random, 32 chars, stored encrypted in SSM. Save it in your password manager.
PASS=$(openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c 32)
aws ssm put-parameter --name /property-analyser/passcode --type SecureString --value "$PASS"
echo "$PASS"

# 3. Build and deploy the Lambda
cd infra
sam build
sam deploy --guided
#   Stack Name: property-analyser-api      Region: us-east-1
#   Parameter AlertEmail: <your email>     (blank = no budget alert)
#   other parameters: press Enter for the defaults
#   "ApiFunction Function Url has no authentication. Is this okay?" → y
#     (the passcode check inside the Lambda is the auth)
#   Save arguments to configuration file → Y   (samconfig.toml is git-ignored)
# Copy the ApiUrl output.
```

If the deploy fails with *"Specified ReservedConcurrentExecutions … decreases account's
UnreservedConcurrentExecution below its minimum"*, your account's concurrency quota is
low. Re-run with `sam deploy --parameter-overrides ReservedConcurrency=0`.

### 4. Check it

```bash
URL=<ApiUrl, no trailing slash>
curl -s -o /dev/null -w '%{http_code}\n' "$URL/properties"           # 401
curl -s -H "x-passcode: $PASS" "$URL/properties"                      # {"items":[]}
curl -si -X OPTIONS "$URL/properties" \
  -H 'Origin: https://property.dhanjas.com' \
  -H 'Access-Control-Request-Method: GET' \
  -H 'Access-Control-Request-Headers: x-passcode' | grep -i access-control
```

### 5. Upload properties

```bash
npm ci
node scripts/put-property.mjs --dry-run ../data/*.json   # validate only
node scripts/put-property.mjs ../data/*.json             # write (skips _template.json)
```

The item `id` is the file name without `.json`. Re-uploading a file overwrites that
item; point-in-time recovery keeps the old versions. Each file must match
`data/_template.json`: the same fields, all strings, plus an optional `_meta` object.

### 6. Turn it on in the site

In `index.html`, set `const CLOUD_API = '<ApiUrl>';` and push to `main`.
A **☁ Load from cloud** button appears in the header. It asks for the passcode once
and keeps it in that browser's `localStorage`.

## Changing the passcode

```bash
aws ssm put-parameter --name /property-analyser/passcode --type SecureString --overwrite --value "<new>"
```

Running Lambda copies cache the old passcode until they're recycled, which happens
within minutes to hours. To switch over immediately, make any configuration change,
which starts fresh copies:

```bash
FN=$(aws cloudformation describe-stack-resource --stack-name property-analyser-api \
  --logical-resource-id ApiFunction --query StackResourceDetail.PhysicalResourceId --output text)
aws lambda update-function-configuration --function-name "$FN" --description "passcode rotated $(date +%F)"
```

The site asks for the new passcode the next time it gets a 401.
