# Handoff: cloud loading

For a Claude Code session (or you) on the Mac, in a clone of
`dhandeep/property-analyser-v2`. Start with `git pull` on `main`.

## Where things stand

- **Cloud loading is deployed and working** (2026-12-29) at https://property.dhanjas.com:
  sign-in and loading a property were tested on the live site.
- `CLOUD_API` and `GOOGLE_CLIENT_ID` are set in `index.html`. If either is empty,
  **☁ Load from cloud** is hidden.
- AWS (us-east-1): stack `property-analyser-api`, table `property-analyser` with
  point-in-time recovery on, allowlist in SSM. The budget alert is off (`AlertEmail` not set).
- The table holds 9 properties. 5 of them also have a newer schema version 2 record with
  research groups (status, price history, comps, risk, tax and so on), shown in the site's
  research tabs. Decisions are read-only: the site can't save.

> **Don't upload `data/*.json` as they are.** Both files are older than the table's
> versions. An upload is stamped with the current time, so the old data would become the
> default on the site. Update the files from the table first, or upload only new files.

What's built:

| Part | Where | Notes |
|---|---|---|
| Read-only Lambda (function URL) | `infra/src/index.mjs` | `GET /properties`, `GET /properties/{id}[?version=]`; nothing writes |
| Google sign-in check | `infra/src/google-auth.mjs` | Verifies the Google ID token (RS256, iss, aud, exp, email_verified) and an email allowlist read from SSM |
| Version ordering | `infra/src/versions.mjs` | Digit runs compare as numbers; highest version is the default |
| SAM template | `infra/template.yaml` | IAM: GetItem/Query/Scan on the one table + read the SSM parameter; CORS only `https://property.dhanjas.com`; reserved concurrency 5; optional budget alert |
| Upload script | `infra/scripts/put-property.mjs` | Uses your local AWS creds; validates against `data/_template.json` |
| Full deploy guide | `infra/README.md` | Steps 0–6, for a deploy from scratch |

Tests: `cd infra && npm ci && npm test` → 31 pass.

## Table

`property-analyser`, us-east-1, on-demand.
**Partition key `id` (S), sort key `version` (S).**
Versions look like `2026-12-29T00:00:00.000Z`; uploads default to the current
time in that format. All other values are strings, plus an optional `_meta` object.

A table's key can't be changed in place. Don't delete the table to change it without
exporting the data first. `describe-table`'s `ItemCount` can lag by hours; to see what is
really there, use `aws dynamodb scan --table-name property-analyser --select COUNT`.

## AWS access

Use the restricted profile, not root:

```bash
export AWS_PROFILE=property-analyser AWS_REGION=us-east-1
aws sts get-caller-identity            # expect the property-analyser-deploy role
```

It can read and add table items but **not delete** them, and it covers this stack, its
Lambda and logs, and `/property-analyser/*` in SSM. Keep the stack name
`property-analyser-api`, or the deploy is denied. Updating the
Lambda with this profile works. If another action is denied, add that permission to the
role rather than going back to root.

## Common tasks

Node 22 is keg-only in Homebrew, so put it on the path first:
`export PATH=/opt/homebrew/opt/node@22/bin:$PATH`

```bash
# Upload a new property, or a new version of one (the id is the file name)
cd infra && npm ci
node scripts/put-property.mjs --dry-run ../data/<file>.json
node scripts/put-property.mjs ../data/<file>.json
# A re_properties_*.json export works too. Existing versions are never overwritten.

# Redeploy after changing infra/src or infra/template.yaml
npm test
sam build
sam deploy --stack-name property-analyser-api --resolve-s3 --capabilities CAPABILITY_IAM \
  --parameter-overrides GoogleClientId=<GOOGLE_CLIENT_ID from index.html>

# Check the API: expect 401, plus access-control-allow-origin for the site
curl -si "<CLOUD_API from index.html>/properties" -H "Origin: https://property.dhanjas.com" | head -20
```

To change who can sign in, or to deploy from scratch, see `infra/README.md`.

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
