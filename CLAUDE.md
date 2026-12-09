# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Chronas API is a Node.js / Express REST API for the Chronas historical timeline application. It runs as an AWS Lambda Web Function behind CloudFront at `api.chronas.org`, backed by **DynamoDB**. All API routes are under `/v1`. Uses native ESM (`"type": "module"` in package.json).

The repo is fully decoupled from CDK as of 2026-05-04. Infrastructure is managed via `aws` CLI; the source of truth lives in [infra/](infra/README.md).

## Build & Development Commands

```bash
npm test                     # Unit tests (server/tests/unit) against dynalite
npm run test:integration     # Round-trip tests through real Express + dynalite (server/tests/integration)
npm run test:coverage        # c8 coverage report
npm run lint                 # ESLint with auto-fix
npm run test:postman:local   # The Postman collection against the API on this machine (dynalite), with its gate checks
npm run test:postman:coverage  # The same, plus the code coverage of the run
npm run test:postman:dev     # Newman/Postman tests against dev
npm run test:postman:prod    # Newman/Postman tests against production (needs API_SMOKE_PASSWORD)
```

`test:integration` is a separate suite — it spins up the real Express app and
exercises controllers end-to-end. CI runs it on every pull request and before
every deploy.

**Always done before a deploy:** `npm run test:integration` runs the Postman
collection against the real server on a local database (dynalite). It fails if
an assertion fails, a route has no request, or a write leaves the sandbox
items, and a failure stops the workflow before anything is deployed. Keep it
that way: don't remove the step from `deploy-prod.yml` or `pr-ci.yml`, don't
give it `continue-on-error` or an `if:`, and don't skip or loosen
`server/tests/integration/postman-collection.test.js` to get a deploy through.
That test checks the two workflows for this as well.

If you change
`scripts/data-validation/apply-corrections-core.js`, keep it green — it pins
write-shape contracts (e.g. `metadata.add` must use
`PUT /v1/metadata/:dim/single`, not `POST /v1/metadata` which silently no-ops
on flat dimension docs).

Single test file:
```bash
cross-env NODE_ENV=test mocha --require server/tests/helpers.js server/tests/unit/dynamo-foundation.test.js --exit
```

Local run: `AWS_LAMBDA_HTTP_ENDPOINT=127.0.0.1:3000 JWT_SECRET=dev node index.js` (needs AWS credentials or `DYNAMODB_ENDPOINT` for data). Testing is otherwise via dynalite in unit/integration tests (including the Postman collection, `npm run test:postman:local`) and Postman against production. Key required env var: `JWT_SECRET` (or `JWT_SECRET_PARAMETER`, the SSM SecureString the Web Function loads it from; `SECRET_CONFIG_NAME` for a Secrets Manager secret). Entry point: `index.js` → `web-server.js`.

## Production Architecture (AWS, eu-west-1, account 937826731833)

Since 2026-10-13: `api.chronas.org` and `d24mkpax7rmotx.cloudfront.net` → CloudFront `E1KTIK2H0W8J2Q` → **Lambda Web Function** `chronas-api`. Runbook and resource list: [docs/WEB_FUNCTION_CUTOVER.md](docs/WEB_FUNCTION_CUTOVER.md).

- **Web Function** (serves all traffic): `chronas-api`, `nodejs26.x` (since 2026-12; `nodejs24.x` before, so a rollback to an older revision also goes back to Node 24), arm64, entry `index.js` → `web-server.js`. Endpoint `prod`, `IamAuth`: only CloudFront may call it (resource policy scoped to `E1KTIK2H0W8J2Q`, OAC `chronas-api-web-oac`); unsigned direct calls get 403. Routing is pinned (`autoDeploymentMode` Disabled) and moved only by deploys. `maxEnvironments` 10 since 2026-10-28 08:31 UTC, kept after a 24-hour test (decided 2026-11-04): about 2.9 environments on average, about +$3/month, and 0 capacity 429s, where at 2 (the smallest value the setting accepts) they came almost daily; set with `web-function.sh scale`; `rateLimit` 100 req/s. Role `chronas-api-web-function-role`, code in the versioned bucket `chronas-lambda-web-artifacts` (one immutable key per commit; never delete object versions a revision uses; Lambda cleans up revisions beyond about 50, so keep the rollback target routed or be ready to recreate it). Logs `/aws/lambda/web/chronas-api` and `.local` (WARN+, 3 days; Lambda writes every event to both). Managed with [infra/api-edge/web-function.sh](infra/api-edge/web-function.sh); `aws lambda-web` needs AWS CLI ≥ 2.37.13.
- **CloudFront (API)**: `E1KTIK2H0W8J2Q`. Behaviors `/v1/areas/*`, `/v1/metadata*`, `/v1/markers*` use `ChronasApiPublicV4` (cached only when the origin says `public`, at most 7 days; spec in `infra/api-edge/edge-config.mjs`; live when checked on 2026-12-07; `ChronasApiPublicV3`, at most 1 day, is the rollback, see [infra/api-edge/README.md](infra/api-edge/README.md)). The origin has `OriginHttpVersion: http2` since 2026-12-07: CloudFront offers HTTP/2 to the Web Function endpoint and falls back to HTTP/1.1, which is all the endpoint accepted that day (#241); the scripts refuse an AWS CLI that doesn't know the field (2.42.2 does). The default uses `ChronasApiDynamicV3`. Both key on `Authorization`; origin request policy AllViewerExceptHostHeader; 5xx are not cached. Managed with [infra/api-edge/](infra/api-edge/README.md).
- **Edge invalidation** ([server/helpers/edge-invalidation.js](server/helpers/edge-invalidation.js)): every successful write to areas, markers, metadata or links marks its paths in the model that writes (areas `/v1/areas/*`; markers `/v1/markers*` and `/v1/metadata*`, because getLinked embeds markers; metadata and links `/v1/metadata*`). The environment that handled the write sends one `CreateInvalidation` about 15 s later, then at most every 2 minutes while writes continue; CloudFront needs another 10–100 s. Votes never cause one of their own. Failures log `edgeInvalidationFailed` (WARN) and retry with backoff; SIGTERM sends what is due. Needs `CLOUDFRONT_DISTRIBUTION_ID` (revision env) and the role's `InvalidateApiEdge` statement. Public reads get `s-maxage` 7 days while invalidation works; otherwise their previous value, at most 1 day ([server/helpers/edge-cache.js](server/helpers/edge-cache.js)). A write clears only its own environment's in-process caches, so a read from an entry older than 5 s gets at most that entry's remaining time (≤ 1 h). Scripts that write through the models invalidate themselves ([scripts/data-validation/edge-invalidation-cli.js](scripts/data-validation/edge-invalidation-cli.js)). After a DynamoDB console edit, a failed invalidation, or a manual `web-function.sh rollback` (it doesn't invalidate, and it refuses a target without `CLOUDFRONT_DISTRIBUTION_ID` while `ChronasApiPublicV4` is assigned), run `aws cloudfront create-invalidation --profile chronas-prod --distribution-id E1KTIK2H0W8J2Q --paths "/v1/areas/*" "/v1/markers*" "/v1/metadata*"`.
- **Retired 2026-10-13**: API Gateway (`2g4uy0bdoe`, its `api.chronas.org` custom domain and regional certificate) and the classic Lambda functions with their CloudFormation stacks. There is no second path to roll back to: a bad deploy rolls back to the previous Web Function revision, and CloudFront changes roll back with `infra/api-edge/restore-cloudfront.sh`.
- **Database**: DynamoDB (8 in-use tables, `chronas-*` prefix, PAY_PER_REQUEST). PITR backups + deletion protection enabled.
- **Statistics**: Pre-computed JSON in S3 (`s3://chronas-frontend-new/api/statistics.json`)
- **Secrets**: since 2026-10-28 the JWT secret is the SSM Parameter Store SecureString `/chronas/jwt-secret` (Standard tier, AWS managed key `aws/ssm`, no charge), a byte-identical copy of the `JWT_SECRET` field of Secrets Manager `/chronas/secrets` ([infra/api-edge/jwt-secret-ssm.sh](infra/api-edge/jwt-secret-ssm.sh) `copy`, `verify`). The revision sets `JWT_SECRET_PARAMETER`; `config/bootstrap.js` loads `JWT_SECRET` from it before the app is imported and tries nothing else, so a failed read fails startup (generic 503 from `web-server.js`, one `Startup failed: <name> <message>` line per attempt; a deploy rolls back). Tokens expire 12 h after login (since 2026-11-26; tokens without `exp` are refused), so a changed value logs every admin out at once. `/chronas/secrets` is scheduled for deletion with a 30-day recovery window: restore it before any rollback to a revision from before the switch (one that sets `SECRET_CONFIG_NAME`); `web-function.sh rollback` refuses such a target until then. Rotation and retirement: [infra/README.md](infra/README.md#jwt-secret). No secrets in Web Function environment variables.
- **Deployment**: GitHub Actions ([`.github/workflows/deploy-prod.yml`](.github/workflows/deploy-prod.yml)) on push to `master`: tests (Node 26; always including the Postman collection against the local server, see [Testing](#testing)) → zip → new Web Function revision → endpoint moved → CloudFront invalidation → `/v1/version` check → Postman → automatic rollback to the previous revision on failure → version bump committed onto `master`. The bump is written onto `master` as it is at that moment and retried, so a merge during the deploy does not fail the run, and the next deploy counts on from it ([.github/scripts/version-bump.sh](.github/scripts/version-bump.sh)). **No CDK in the deploy path.**
- **Frontend**: S3 bucket `chronas-frontend-new`, served at `chronas.org` via CloudFront
- **Cost**: September 2026 was $5.56. The Web Function measured $0.332/day gross on 2026-10-14, about $10.1/month before tax (≈ $12 with tax): memory 81%, vCPU 15%, requests 4%. Account credits offset it for now (net $0 while they last). Memory is billed for the environments' whole lifetime: about 0.405 GB per environment-second (Cost Explorer), with 2 environments up while traffic is continuous. Logs are kept 3 days. No NAT Gateway, no WAF.
- **Why 2 environments run almost all the time** (measured 2026-10-13 to 10-15): the docs have no minimum or reserved-environment setting and say the endpoint scales to zero when there is no traffic, but Lambda keeps spare environments ("headroom") ahead of demand, up to `maxEnvironments` (web-functions-scaling.html). Origin traffic is continuous in about 84% of minutes, so the endpoint sits at 2. It scaled to zero after about 5–6 idle minutes at least 6 times in 35 h (the docs give no idle period), and Lambda also replaces environments without any idle gap (about 22 fresh starts in 35 h). An environment starts at about 150 MB and grows to about 430 MB over hours. Levers: memory per environment (`NODE_OPTIONS`, cache sizes), fewer origin requests (edge cache), and `maxEnvironments`, which can't go below 2. A higher cap raises the always-on count: at 3 (2026-10-13 until 19:36 UTC) the endpoint ran 2.5–3.0 environments on average, at about $3.50/month each.

### Lambda Entry Points

[index.js](index.js) → [web-server.js](web-server.js) is the entry for the Lambda Web Function runtime (Node 26). The runtime loads `index.js` by default; `AWS_LAMBDA_NODEJS_ENTRYPOINT` could name another file (documented, not reserved), but this package doesn't set it. `web-server.js` listens on `AWS_LAMBDA_HTTP_ENDPOINT` immediately and holds requests until [config/bootstrap.js](config/bootstrap.js) has loaded the secret and imported the Express app. One process serves every concurrent request of an environment, so keep request data out of module-level state, and never leave a promise rejection unhandled: `web-server.js` logs an `unhandledRejection` and keeps serving, and exits (code 1, after the 900 ms grace period) on an `uncaughtException`. If something must keep working after the response, report failures with [`passError`/`logLateError`](server/helpers/pass-error.js) instead of answering twice.

**AWS SDK timeouts**: every client sets `throwOnRequestTimeout: true`; without it `requestTimeout` only logs a warning and a stalled call waits indefinitely. DynamoDB and S3: 1 s connect, 5 s per attempt, 3 attempts (about 15 s worst case, under the 25 s revision timeout). Secrets Manager or Parameter Store at startup: 1 s connect, 2 s per attempt, 2 attempts. CloudFront (invalidations, after the response): 1 s connect, 5 s per attempt, 3 attempts.

**Logging**: the runtime captures stdout and stderr and filters by `applicationLogLevel` (`WARN` in prod). `console.*` calls carry a level; raw `process.stdout`/`stderr` lines don't and were not delivered at WARN in our test, which is why [config/winston.js](config/winston.js) sets `forceConsole`. Use `console.warn`/`console.error` (or winston) for anything that must reach CloudWatch, and pass one object (not a `JSON.stringify` string) so Lambda writes it as queryable JSON in `message`. Every 5xx the app sends logs exactly one `http5xx` line (method, route template, status, duration, `lambda-web-request-id`; [config/http-5xx-log.js](config/http-5xx-log.js)): `HTTPResponseStatusClass5XX` minus those lines is the number of 5xx Lambda returned itself, apart from the 503s `web-server.js` sends while startup fails (they never reach Express; each attempt logs one `Startup failed` line). Errors that went through `next(err)` also get winston's `middlewareError` line with the stack. Requests slower than 5 s log `slowRequest`. A V8 heap failure or crash shows up as a WARN `platform.invokeReport`/`initReport` failure (`Runtime.ExitError`, `Runtime.Exit`, `Runtime.Unreachable`, `Runtime.OutOfMemory`), not as an application line.

**Memory**: the revision sets `NODE_OPTIONS=--max-old-space-size=384 --max-semi-space-size=4`. With only the heap flag, Lambda doesn't set `--max-semi-space-size` and the young generation grows to Node's default; the semi-space flag lowered peak RSS in a 400-year area sweep on Node 24 from 331 to 222 MB; measured again on Node 26 (2026-12-07), 4 MB still costs least (8 MB: about 12% less CPU but 2–4% more memory). The in-process caches ([area.dynamo.js](server/models/dynamo/area.dynamo.js) 4 MB, 1 h; [metadata.dynamo.js](server/models/dynamo/metadata.dynamo.js) 8 MB, 1 h) count JSON length, which understates their heap use about 4×, and far more for year-keyed maps: the SDK builds `{"1000": "Rome"}` key by key and V8 reserves up to 12 KB for such a one-key object, so scan-backed metadata lists read only `_id`, `name`, `score` and `coo` and load full items for the page only (at most 1000, at most 2 such loads per process). A lower heap cap doesn't save memory: in a local 1,300-request profile (2026-10-28) cap 384 peaked at 238 MB RSS and cap 256 at 255 MB, so 384 stays.

### DynamoDB Tables

In use: `chronas-markers`, `chronas-areas`, `chronas-metadata`, `chronas-users`, `chronas-flags`, `chronas-revisions`, `chronas-links`.

Unused but not deleted (kept for potential future reactivation): `chronas-collections`, `chronas-games`, `chronas-board`. The matching `/v1/collections`, `/v1/game`, and `/v1/board/forum/*` endpoints return **410 Gone** (as does `/v1/contact`, which had no table). The new frontend has no forum/community functionality, so the board table is no longer read on the request path (retired 2026-05-07 after a CloudWatch RCU spike alarm — every `GET /v1/board/forum/:slug/discussions` was scanning the full 103 MB table for forum metadata).

The `USE_DYNAMODB_*` feature flags are gone (2026-12-08): DynamoDB is the only store, and links are always read from `chronas-links`. The models for the board and flags tables were removed with them; the tables stay.

### Legacy (disabled/deleted)

- **Mongoose + DocumentDB**: All driver code removed 2026-05-04. Final DocumentDB snapshot: `chronas-docdb-final-snapshot-2026-04-29`.
- **VPC**: Lambda detached from VPC 2026-04-29. VPC ENI IAM permissions removed 2026-05-04.
- **CDK**: `chronas-cdk` sibling repo retired as the infra source 2026-05-04. **Never run `cdk deploy` or `cdk destroy`.** The API stacks (`ApiGatewayStack`, `ChronasApiLambdaStack*`, `DnsStack`, `MetaDataLinkStack`, `LambdaDeploymentStack`, `CloudwatchStack`) were deleted 2026-10-13. The remaining stacks (`SecretStack` holds `/chronas/secrets`; frontend, certificate, Amplify, network, CodeBuild and the GitHub user stacks) are not part of the API path; don't delete them without checking what they hold.
- **API Gateway + classic Lambda**: retired 2026-10-13 after the move to the Web Function (see [docs/WEB_FUNCTION_CUTOVER.md](docs/WEB_FUNCTION_CUTOVER.md)).
- **Legacy frontend** (`old.chronas.org`, repo `chronas`): removed 2026-12-07. Deleted: the CloudFormation stack `ChronasFrontendS3Stack` (CloudFront `E3V9JG5DMH4162`, bucket `chronas-frontend-937826731833`, five cache policies) and the `old.chronas.org` DNS record; the repo's deploy workflow is disabled. The API still accepts the request shapes it sent (`count`, `type`, metadata by `year`), because third parties use `api.chronas.org` too. The shared certificate `b9685497-…` and `FrontendCertificateStack` stay: `chronas.org` and `api.chronas.org` use them.
- **Application Insights**: Azure telemetry removed 2026-05-04.
- Azure Pipelines, Travis CI, Docker/Kubernetes, CodeBuild — all disabled. GitHub Actions is the sole deployment pipeline.

## Code Architecture

**Config layer** (`config/`):
- [config.js](config/config.js) — Joi-validated `NODE_ENV` and `JWT_SECRET`; loads a local `.env` (or `.env.test`) via dotenv. Everything else is read from `process.env` where it is used
- [bootstrap.js](config/bootstrap.js) — runtime-neutral startup: loads `JWT_SECRET` from Secrets Manager (`SECRET_CONFIG_NAME`) into `process.env`, where it wins over an environment variable, **before** the Express app is imported (`config.js` and every route read it at module load)
- [express.js](config/express.js) — Middleware stack: `no-store` default, the `http5xx` line, body-parser, CORS, Helmet, slow-request warning, Winston error logger. CORS allows any `https://*.chronas.org` subdomain by default via regex; additional origins can be added via `ALLOWED_ORIGINS` env var (comma-separated). No method-override: Lambda strips `X-HTTP-Method-Override`
- [http-5xx-log.js](config/http-5xx-log.js) — one `console.error` object per 5xx response, with the route template
- [performance.js](config/performance.js) — `console.warn` for requests slower than 5 s (Web Functions publish no latency metric)

**Request flow**: CloudFront → Web Function endpoint (OAC) → `web-server.js` → Express middleware → `/v1` routes → controllers → DynamoDB models (`server/models/dynamo/`)

**Conventions**:
- Routes, controllers, and models follow 1:1 naming per resource (e.g., `marker.route.js` / `marker.controller.js` / `marker.model.js`)
- Active resources: markers, areas, metadata, revisions (single read only), statistics, auth (login only), health, version
- Retired resources (410 Gone): collections, game, board/forum, contact (retired 2026-10-13: no traffic, Mailgun was never configured in prod, and its sanitize-html dependency became ESM-only, which the Lambda `nodejs22.x` runtime cannot `require()`), social logins `/v1/auth/login/{google,facebook,github,twitter}` (retired 2026-10-13: neither frontend could complete them, and the client secrets were revoked), `/v1/areas/aggregateProvinces`, `/aggregateMetaCoo` and `/aggregateDimension` (retired 2026-10-15: they streamed through a database cursor the DynamoDB models never had; no frontend calls them), and since 2026-11-26 after the AWS pentest (no real use in the 60 days before; see the PR): `/v1/flags` (all methods), `/v1/users/*` (highscore, sustainers, profile read, edit, delete), `/v1/auth/signup`, `/v1/auth/refresh`, `/v1/metadata/:id/upvote` and `/downvote`, `/v1/revisions` (the list) and revision PUT/DELETE (revert). The tables stay. Handler: `retired(message)` in [server/helpers/require-auth.js](server/helpers/require-auth.js)
- Error responses: `load()` handlers answer 404 only when the item is missing (`e.status === 404`) and pass anything else (throttling, outages) to `next(e)`, so it is a 5xx and never edge-cached as a 404 or an empty placeholder. Handlers pass errors to `next()` instead of `res.status(500).send(e)`, so SDK error details don't reach clients. `/v1/statistics` answers 404 while `statistics.json` doesn't exist
- Area range edits (`PUT /v1/areas`, `PUT /v1/areas/replace`): a range of up to 11 years is written before the answer; a longer one answers `OK` first and writes the years and the revision afterwards, so a failure only logs `errorAfterResponse` (the data-validation scripts stay at 10 years per batch). A replace then moves the links of the replaced entity (`ae|<dimension>|<id>`, linked items whose year is in the range) to the new one and, for a ruler, renames it in the participants of wars strictly inside the range, read through `GSI-SubtypeYear`, never a Scan (since 2026-12-09, #248)
- Request validation uses Joi schemas in `config/param-validation.js`. The public list reads (`GET /v1/markers`, `GET /v1/metadata`, `getLinked`) check their query parameters with [server/helpers/read-params.js](server/helpers/read-params.js) before DynamoDB (since 2026-11-26, pentest F3/F4/F14): a value that can't be right (non-integer or negative limit, year beyond ±10000, `end` before `year`, malformed `%` escape, oversized key, a parameter given twice, an unknown metadata `type`) answers 400; sizes are clamped (markers `limit`/`count` and metadata `start`/`end` at 10000, offset at 100000); list values are deduplicated. A markers type/year query reads at most `MAX_QUERY_ITEMS` (20,000) items: each page reserves its `Limit` from a per-request budget before it is sent. `GET /v1/metadata/:id/getLinked` checks `source` before any read and no longer loads the `:id` document. `DynamoQuery.limit()` turns a non-positive limit into `DEFAULT_PAGE_SIZE` (50) instead of no limit. When a client starts sending a new parameter or a larger value, extend read-params.js first
- `/v1/welcome` and `/v1/version/welcome` are the keep-alive check: one GetItem on the revisions summary item `__stats__` (its `lastEdit` is moved forward by every `Revision.save()`; revision scans skip it) plus the user count from DescribeTable, cached 10 min. No Scan. A failed GetItem answers 5xx. Seed once with `scripts/migration/seed-revision-last-edit.js`
- All async code uses promises (not async/await in older controller code)

**Authentication**:
- JWT tokens contain: id (email), username, privilege (1-5), score, subscription status, and `exp` (12 h, `TOKEN_LIFETIME`)
- Every authenticated route uses `requireAdmin` from [server/helpers/require-auth.js](server/helpers/require-auth.js): `express-jwt` (decoded token on `req.auth`); a token without `exp` is refused (401; closes the tokens issued before 2026-11-26 that never expired); the claim must say privilege 5; then the account is read from `chronas-users` and must still exist, still have privilege 5 and the same `tokenVersion` as the token's `tv` claim. So demoting or deleting an admin takes effect at once. To revoke an admin's tokens, raise `tokenVersion`: `aws dynamodb update-item --profile chronas-prod --table-name chronas-users --key '{"_id":{"S":"<email>"}}' --update-expression 'ADD tokenVersion :one' --expression-attribute-values '{":one":{"N":"1"}}'`. Area, marker, metadata and statistics routers call `adminWrites(router)` first, so every POST/PUT/PATCH/DELETE on them needs an admin before any `router.param` loader reads DynamoDB. Since 2026-11-26 the only admin is `postman@aui.de` (also the Postman deploy check's account); the data-validation scripts log in as an admin. Login stays open to every account, but other accounts' tokens can't do anything.
- [server/helpers/privileges.js](server/helpers/privileges.js) has only `isAdmin` (privilege ≥ 5). A Patreon subscription no longer bypasses anything (it did until 2026-11-26)
- Social logins (Google, Facebook, GitHub) were retired 2026-10-13: `/v1/auth/login/{google,facebook,github,twitter}` return 410 Gone. Accounts log in with email and password only.

**Database (DynamoDB)**:
- User model uses email (lowercased) as `_id`
- Marker model: GSI-TypeYear for the hot query path (year + type filter), GSI-PartOf for area lookups
- Marker types: `'a', 'at', 'e', 'm', 'op', 'p', 'r', 's', 'c', 'ca', 'w'`
- Links: normalized per-entity items in `chronas-links` table (decomposed from monolithic doc)
- Large metadata items (provinces, ruler) are gzip-compressed transparently via `compression.js`
- Revisions gzip `nextBody`/`prevBody` once they reach 100 KB together (`bodyCompressed`, decoded on read); still over 350 KB compressed, the revision is stored without bodies (`bodyOmitted`, `bodyBytes`) and logs `revisionBodyOmitted` (WARN), so a large edit is never blocked by its own history (#164)
- Areas: `null` values in province arrays are restored to `""` on read for frontend compatibility
- `$in` arrays >100 items are auto-chunked in [dynamo-query.js](server/models/dynamo/dynamo-query.js) to stay under the DynamoDB IN operator limit

## Testing

- **Unit/Integration tests**: Mocha + Chai (2026-12-09: 661 unit tests, 162 integration tests). DynamoDB models tested against dynalite (in-memory emulator). Test env auto-configured in `server/tests/helpers.js`. `server/tests/integration/web-server.test.js` starts `web-server.js` and `index.js` as their own processes, the way the runtime does (startup, SIGTERM, unhandled rejections, stalled Secrets Manager and DynamoDB endpoints).
- **Postman/Newman tests**: `PostmanTests/chronas-enhanced.postman_collection.json` — 155 requests, 854 assertions, reaching 55 of the 56 registered endpoints (all but `POST /v1/statistics/refresh`, of which only the token check is called). It is the post-deploy check (a failure rolls back), so `server/tests/integration/postman-collection.test.js` runs it first against the real server on dynalite (part of `npm run test:integration`; alone: `npm run test:postman:local`) and fails when an assertion fails, an endpoint has no request, an admin-only endpoint is not also called without a token, a write is outside the sandbox (`test_marker`, `test_metadata_item`, `culture.test_field`, area year 9999), a workflow uses another newman version than the devDependency, or `deploy-prod.yml` or `pr-ci.yml` no longer runs `npm run test:integration` as a step that stops the job (in the deploy workflow: before the deploy step). So this gate always runs before a deploy, and a new route needs a request in the collection. The password is the variable `smokePassword` (the workflows pass the secret `API_SMOKE_PASSWORD`; it is in no file). Without it, as in the Postman app until someone enters it, the run fails once at the login and skips the requests that need the admin token; with it no request may be skipped (both tested). Running it in the Postman app and the rules for requests that run against production: [PostmanTests/README.md](PostmanTests/README.md). `npm run test:postman:prod` runs it against prod.
- **Playwright E2E**: `e2e-tests/dev-smoke.spec.js` — 12 tests covering API + frontend, run against deployed dev env.

## Infrastructure changes

**Never use CDK.** The `chronas-cdk` sibling repo is retired. Infrastructure changes go through the scripts in [`infra/api-edge/`](infra/api-edge/README.md) (Web Function, role policy, CloudFront, alarms, the JWT secret), described in [infra/README.md](infra/README.md). Each is a dry run unless called with `--apply --confirm "<phrase>"` and snapshots state into the gitignored `infra/backups/` first (`EDGE_BACKUP_DIR` overrides that directory, for tests). The role's inline policy is the file [infra/api-edge/web-function-role-policy.json](infra/api-edge/web-function-role-policy.json), applied as a whole with `web-function.sh role-policy`. `aws lambda-web` needs AWS CLI ≥ 2.37.13.
