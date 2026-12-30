# Handoff: deploy cloud loading

For a Claude Code session (or you) on the Mac, in a clone of
`dhandeep/property-analyser-v2`. Start with `git pull` on `main`.

## Where things stand

- `main` is at `0a9c5d7` and live at https://property.dhanjas.com (Pages deploys green).
- The code for cloud loading is finished and tested. **Nothing is deployed to AWS yet.**
- In the site, **☁ Load from cloud** stays hidden until `CLOUD_API` and
  `GOOGLE_CLIENT_ID` are set in `index.html` (lines ~371–372, both `''` now).

What's built:

| Part | Where | Notes |
|---|---|---|
| Read-only Lambda (function URL) | `infra/src/index.mjs` | `GET /properties`, `GET /properties/{id}[?version=]`; nothing writes |
| Google sign-in check | `infra/src/google-auth.mjs` | Verifies the Google ID token (RS256, iss, aud, exp, email_verified) and an email allowlist read from SSM |
| Version ordering | `infra/src/versions.mjs` | Digit runs compare as numbers; highest version is the default |
| SAM template | `infra/template.yaml` | IAM: GetItem/Query/Scan on the one table + read the SSM parameter; CORS only `https://property.dhanjas.com`; reserved concurrency 5; optional budget alert |
| Upload script | `infra/scripts/put-property.mjs` | Uses your local AWS creds; validates against `data/_template.json` |
| Full deploy guide | `infra/README.md` | Steps 0–6; this file is the short version |

Tests: `cd infra && npm ci && npm test` → 26 pass.

## Table

`property-analyser`, us-east-1, on-demand.
**Partition key `id` (S), sort key `version` (S).**
Versions look like `2026-12-29T00:00:00.000Z`; uploads default to the current
time in that format. All other values are strings, plus an optional `_meta` object.

A table's key can't be changed. If the table exists with only `id`, delete and
recreate it (step 2). Nothing has been uploaded yet, so nothing is lost.

## Steps

```bash
# 1. Tools and account
brew install awscli aws-sam-cli node@22
export AWS_REGION=us-east-1
aws sts get-caller-identity            # confirm the right account

# 2. Table (skip create-table if it already has id + version)
aws dynamodb describe-table --table-name property-analyser \
  --query 'Table.KeySchema' 2>/dev/null
aws dynamodb create-table --table-name property-analyser \
  --attribute-definitions AttributeName=id,AttributeType=S AttributeName=version,AttributeType=S \
  --key-schema AttributeName=id,KeyType=HASH AttributeName=version,KeyType=RANGE \
  --billing-mode PAY_PER_REQUEST
aws dynamodb wait table-exists --table-name property-analyser
aws dynamodb update-continuous-backups --table-name property-analyser \
  --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true
```

**3. Google OAuth client** (browser, free): Google Cloud Console → APIs & Services.
- OAuth consent screen: External, leave in **Testing**, add your Gmail as a test user.
- Credentials → Create OAuth client ID → **Web application**.
  Authorized JavaScript origin: `https://property.dhanjas.com`
  (optionally `http://localhost:8000` for local testing). No redirect URI needed.
- Copy the client ID (`…apps.googleusercontent.com`). It is public, not a secret.

```bash
# 4. Who may sign in (kept in SSM, not in the repo)
aws ssm put-parameter --name /property-analyser/allowed-emails \
  --type String --value "<your gmail>"

# 5. Deploy the API
cd infra
sam build
sam deploy --guided --stack-name property-analyser-api
#   GoogleClientId: <client ID from step 3>
#   AlertEmail: optional, sets a $5/month budget alert
#   Answer y to "ApiFunction Function Url has no authentication" (the Lambda checks the Google token)
#   If it fails on reserved concurrency: --parameter-overrides ReservedConcurrency=0
#   Note the ApiUrl output.

# 6. Check: expect 401, plus access-control-allow-origin for the site
curl -si "<ApiUrl>properties" -H "Origin: https://property.dhanjas.com" | head -20

# 7. Upload properties
npm ci
node scripts/put-property.mjs --dry-run ../data/*.json
node scripts/put-property.mjs ../data/*.json
```

**8. Turn it on.** In `index.html` set:

```js
const CLOUD_API = '<ApiUrl, without trailing slash is fine>';
const GOOGLE_CLIENT_ID = '<client ID>';
```

Commit and push to `main`. Then on the site: ☁ Load from cloud → sign in → pick
up to 4 → Load. Each property loads its latest version unless another is picked.

## Rules to keep

- No AWS keys in the site or repo. The site only reads, through the Lambda.
- Don't commit your email: the allowlist lives in SSM, and `samconfig.toml`
  (which would hold AlertEmail) is git-ignored.
- Don't change `calc()` in `index.html`.
- Paste and file loading must keep working.
- Saving from the UI is out of scope. Upload with the script instead.

## If something goes wrong

| Symptom | Likely cause |
|---|---|
| Sign-in shows "isn't allowed" | Email not in `/property-analyser/allowed-emails` (lowercase, comma-separated; picked up within 5 min) |
| Google button errors on origin | The site origin isn't in the OAuth client's JavaScript origins |
| Browser CORS error | `AllowedOrigin` parameter doesn't match the site |
| 500 from the API | `sam logs --stack-name property-analyser-api --tail` |
| Empty list | Nothing uploaded, or wrong region/table |
