# infra/api-edge: CloudFront and Route 53 for api.chronas.org

Scripts for the edge and the Web Function ([docs/API_CLOUDFRONT_WEB_FUNCTIONS_PLAN.md](../../docs/API_CLOUDFRONT_WEB_FUNCTIONS_PLAN.md)). Run them locally with the `chronas-prod` profile, or from the [`API edge` workflow](../../.github/workflows/api-edge-prod.yml).

**Rules.** Every script:
- checks that the credentials belong to account `937826731833`;
- is a dry run unless called with `--apply --confirm "<phrase>"`, where the phrase is the one its dry run prints;
- snapshots state into the gitignored `infra/backups/api-edge/`, which the workflow also copies to `s3://chronas-lambda-deployments/infra-backups/api-edge/<run-id>/`;
- never prints tokens or Lambda environment values.

| Script | Phase | What it does |
| --- | --- | --- |
| `edge-config.mjs` | all | Renders and validates the §6 distribution config from the live one, and holds the policy specs. Pure functions, tested in `server/tests/unit/api-edge-config.test.js` against the snapshots in `fixtures/` (the live config of 2026-10-13, 2026-10-28 and 2026-12-11). |
| `snapshot.sh` | all | Distribution config and ETag, its cache and response headers policies, the distribution status and the DNS record. Refuses an AWS CLI that doesn't know `OriginHttpVersion` (see [HTTP/2 to the origin](#http2-to-the-origin)). |
| `policies.sh` | P3 | Creates the policies named in `edge-config.mjs`: the cache policies of `POLICY_SPECS` (`ChronasApiDynamicV3`, `ChronasApiPublicV4`) and the response headers policy `RESPONSE_HEADERS_POLICY_SPEC` (`ChronasApiResponseHeadersV1`), or checks them against the spec. Never modifies an existing policy, so a changed spec gets a new name; `ChronasApiPublicV3` stays as it is. Phrase `create edge policies`. Tested with a stand-in AWS CLI in `server/tests/integration/api-edge-policies.test.js`. |
| `test-distribution.sh` | P3 | Creates, finds (`status`, `domain`) and deletes the throwaway distribution: the §6 config with no alias and the default certificate. Refuses to delete anything else. |
| `verify.mjs` | P3–P8 | Gate checks against any base URL, JSON summary, exit code 1 on failure. Authenticated checks need `SMOKE_PASSWORD`. With `--expect-cloudfront` it also checks that the edge removes `lambda-web-logstream` and `X-Powered-By` (fails until `ChronasApiResponseHeadersV1` is attached). Not part of the deploy. |
| `apply-cloudfront.sh` | P4, P8 | Renders the target from the live config (`--assign`, `--temporary`, `--web-origin`/`--oac`), refuses on drift, shows the diff, applies with the ETag, waits for `Deployed`, invalidates and waits. Also accepts a live config that is valid with the previous public policy (`PREVIOUS_POLICY_SPECS`) or without the response headers policy. Every behavior gets `ChronasApiResponseHeadersV1`; until `policies.sh` has created it, the dry run shows a placeholder id and `--apply` refuses. Always pass `--assign default=WebFunctionOrigin,areas=WebFunctionOrigin,metadata=WebFunctionOrigin,markers=WebFunctionOrigin --drop-api-gateway`: unassigned behaviors default to the retired `ApiGatewayOrigin`. |
| `restore-cloudfront.sh` | rollback | Puts a snapshot's distribution config back. |
| `route53.sh` | P5 | `status` of the `api.chronas.org` alias (CloudFront since 2026-10-13). |
| `web-function.sh` | P7–P8 | Web Function: `status`, `provision`, `deploy`, `rollback` (only moves the endpoint and doesn't invalidate; refuses a target that would answer 503 because its Secrets Manager secret is scheduled for deletion, or that doesn't invalidate while `ChronasApiPublicV4` is assigned; tested in `server/tests/integration/web-function-rollback.test.js`), `scale <maxEnvironments>`, `role-policy` (diff, snapshot and replace the inline role policy with `web-function-role-policy.json`), distribution access. Used by `deploy-prod.yml`. |
| `jwt-secret-ssm.sh` | — | `copy`: puts the `JWT_SECRET` field of `/chronas/secrets` into the SSM SecureString `/chronas/jwt-secret` and never overwrites another value; `verify`: compares both by SHA-256 and prints only `match`/`mismatch`. The value never reaches the terminal, a snapshot or a command line ([../README.md](../README.md#jwt-secret)). |
| `web-function-alarms.sh` | — | The four Web Function alarms. |
| `edge-logs.sh` | — | `status`, `enable`, `disable`: the distribution's access logs in CloudWatch Logs (us-east-1) and 30 days for the Web Function log groups; see [Edge access logs](#edge-access-logs). Tested with a stand-in AWS CLI in `server/tests/integration/api-edge-logs.test.js`. |

## ChronasApiPublicV4 (7-day edge lifetime)

`ChronasApiPublicV4` is `ChronasApiPublicV3` with a MaxTTL of 7 days instead of 1. It is only safe while the API invalidates its own copies after writes, so the order is:

1. IAM: statement `InvalidateApiEdge` on `chronas-api-web-function-role` (`web-function.sh role-policy`). Live since 2026-10-28.
2. Deploy the API with `CLOUDFRONT_DISTRIBUTION_ID` in the revision.
3. Check that its invalidations work: `aws cloudfront list-invalidations --profile chronas-prod --distribution-id E1KTIK2H0W8J2Q` lists `chronas-api-…` invalidations about 15 s to 2 minutes after the deploy's Postman writes, and the log group has no `edgeInvalidationFailed` line.
4. `./policies.sh --apply --confirm "create edge policies"` (the dry run says `ChronasApiPublicV4 is missing` until then; the phrase was `create cache policies` before the response headers policy).
5. `./apply-cloudfront.sh --assign default=WebFunctionOrigin,areas=WebFunctionOrigin,metadata=WebFunctionOrigin,markers=WebFunctionOrigin --drop-api-gateway`: the dry-run diff is the `CachePolicyId` of the three public behaviors, nothing else. Then the same with `--apply --confirm "apply E1KTIK2H0W8J2Q"`.

Rollback: `./restore-cloudfront.sh <before-apply snapshot> --apply --confirm "restore E1KTIK2H0W8J2Q"` (V3 is never deleted). Restore V3 before rolling the code back past edge invalidation.

## Response headers policy (ChronasApiResponseHeadersV1)

Every behavior of `E1KTIK2H0W8J2Q` gets the response headers policy `ChronasApiResponseHeadersV1` (`RESPONSE_HEADERS_POLICY_SPEC` in `edge-config.mjs`). It only removes two headers from every response, cached or not:

- `lambda-web-logstream`, which the Web Function runtime adds;
- `X-Powered-By`, which Express adds. helmet already removes it, except from answers that fail before helmet runs (a request body that isn't JSON).

It sets no header: helmet, CORS and `Cache-Control` stay with the app, and `lambda-web-request-id` stays, so a request can still be found in the logs. The chronas.org frontend reads neither header, and the Postman collection already asserts that `X-Powered-By` is absent. Response headers policies cost nothing.

Order:

1. `./policies.sh`: the dry run says `ChronasApiResponseHeadersV1 is missing` and prints the policy. Then `./policies.sh --apply --confirm "create edge policies"`. Creating it changes no distribution.
2. `./apply-cloudfront.sh --assign default=WebFunctionOrigin,areas=WebFunctionOrigin,metadata=WebFunctionOrigin,markers=WebFunctionOrigin --drop-api-gateway`: the dry-run diff is one added `ResponseHeadersPolicyId` on each of the four behaviors (default, `/v1/areas/*`, `/v1/metadata*`, `/v1/markers*`), nothing else (checked on 2026-12-11 against the live config, ETag `E1PA6795UKMFR9`). Then the same with `--apply --confirm "apply E1KTIK2H0W8J2Q"`. It waits for `Deployed`, invalidates `/v1/*` and checks the stored config.
3. `node verify.mjs --base https://api.chronas.org --expect-cloudfront` (or the workflow's `smoke` action): the check `the edge removes lambda-web-logstream and X-Powered-By` passes.

Rollback: `./restore-cloudfront.sh <before-apply snapshot>/distribution-config.json --apply --confirm "restore E1KTIK2H0W8J2Q"`. The policy can stay; a changed policy gets a new name (`…V2`), like the cache policies.

## Edge access logs

`edge-logs.sh enable` sends the access logs of `E1KTIK2H0W8J2Q` (CloudFront standard logging v2) to the CloudWatch Logs group `chronas-api-edge-access` in us-east-1, where CloudFront delivers them: one JSON record per request, kept 30 days. It also keeps the Web Function's own log groups (`/aws/lambda/web/chronas-api` and `.local`, eu-west-1) 30 days instead of 3. Names, fields and retention are in `constants.sh` (`EDGE_LOG_*`, `WEB_LOG_RETENTION_DAYS`).

- **Fields** (`EDGE_LOG_FIELDS`): `timestamp(ms)`, `c-ip`, `asn`, `c-country`, `cs-method`, `cs-uri-stem`, `cs-uri-query`, `sc-status`, `sc-bytes`, `time-taken`, `x-edge-location`, `x-edge-detailed-result-type`, `cs(User-Agent)`, `cs(Referer)`, `origin-fbl`. They say who asked and whether the edge answered (`Hit`) or the origin did (`Miss`, `RefreshHit`; 4xx and 5xx answers are `Error` or a more specific error type, whether the origin or CloudFront sent them). `origin-fbl` is the origin's first-byte latency and has a value only when the request reached the origin (`-` otherwise; see [Queries](#queries)). No cookies: CloudFront's default field set has `cs(Cookie)`, so the fields are always named. `fixtures/cloudfront-access-log-fields-2026-12-11.json` holds the fields CloudFront allowed for CloudWatch Logs that day.
- **Cost**: on pay-as-you-go pricing (the distribution has no flat-rate plan) CloudFront delivers 750 bytes of logs per request to CloudWatch Logs at no charge; "any overages incur Amazon CloudWatch Logs charges" (CloudFront pricing page, 2026-12: $0.50 per GB delivered to the Standard log class). The client sets four of the fields (`cs-uri-stem`, `cs-uri-query`, `cs(User-Agent)`, `cs(Referer)`), so a long URL or user agent goes over. Measured over the first full day (2026-12-12 15:08 to 2026-12-13 15:08 UTC; queries under [Record size](#record-size)): 73,476 records, 533 bytes on average, 703 at p99 and 842 at most. 65 records (0.09%) were over 750, by 1,594 bytes in total, far below a cent a month; all of them had user agents of 303–413 characters. `cs(Referer)` averaged 22 bytes, so dropping it would save next to nothing. What remains is storage: about 1.9 million requests a month (2026-11-11 to 2026-12-11) make about 1.2 GB of records, so at most about $0.04 a month at $0.03 per GB-month, plus $0.005 per GB that a Logs Insights query scans (one day of records is about 42 MB). The Web Function groups held about 0.1 MB each for 3 days, so 30 days cost nothing measurable.
- **Clients**: nothing changes for them. Logging is not part of the distribution config, and no response changes.
- **Data**: `c-ip` is the client's address. The group is private to the account and keeps records 30 days; nothing exports it.
- **Permissions**, each matching a call in `edge-logs.sh`:
  - every action, `status` too: `logs:DescribeDeliverySources`, `logs:DescribeDeliveryDestinations`, `logs:DescribeDeliveries` and `logs:DescribeLogGroups`;
  - `enable` also: `logs:CreateLogGroup` and `logs:TagResource` (the group is created with a tag), `logs:PutRetentionPolicy`, `logs:PutDeliverySource` with `cloudfront:AllowVendedLogDeliveryForResource`, `logs:PutDeliveryDestination`, `logs:CreateDelivery` with `logs:PutResourcePolicy` and `logs:DescribeResourcePolicies` (CloudWatch Logs adds the resource policy that lets the delivery service write to the group), and `logs:UpdateDeliveryConfiguration`;
  - `disable` also: `logs:DeleteDelivery`, `logs:DeleteDeliverySource` and `logs:DeleteDeliveryDestination`, plus `logs:DeleteLogGroup` with `--delete-log-group`.

Steps:

1. `./edge-logs.sh` (status), then `./edge-logs.sh enable`: the dry run prints the plan and snapshots the delivery state. On 2026-12-11 the plan was all seven steps (nothing in place, both Web Function groups at 3 days).
2. `./edge-logs.sh enable --apply --confirm "enable edge logs"`. A second run says `Nothing to change.`; a delivery with other fields gets `EDGE_LOG_FIELDS` in place.
3. Records arrive within minutes (CloudFront allows up to 12 hours): `aws logs tail chronas-api-edge-access --region us-east-1 --profile chronas-prod --since 15m`.
4. A day later, run the [Record size](#record-size) query and the hit check under [Queries](#queries). Done for the first full day on 2026-12-13: sizes under **Cost** above, and every hit had `-` in `origin-fbl`.

From the `API edge` workflow: action `edge-logs`, args `enable` (or `disable`), and the phrase as `confirm`.

Off: `./edge-logs.sh disable --apply --confirm "disable edge logs"` deletes the delivery, then the source and the destination. The group stays until its records expire (`--delete-log-group` deletes it at once), and the Web Function groups stay at 30 days.

### Queries

CloudWatch Logs Insights on `chronas-api-edge-access` (us-east-1). Field names with `-` or parentheses need backticks.

Top clients by requests, per hour:

```text
stats count(*) as requests by bin(1h) as hour, `c-ip`, asn, `cs(User-Agent)`
| sort requests desc
| limit 50
```

Top clients by requests that reached the origin on `/v1/areas/*` and `/v1/metadata*`, per hour. A value in `origin-fbl` counts every request that reached the origin, including the ones it answered with 4xx or 5xx (result type `Error`):

```text
filter `cs-uri-stem` like /^\/v1\/(areas\/|metadata)/ and ispresent(`origin-fbl`) and `origin-fbl` != "-"
| stats count(*) as origin_requests by bin(1h) as hour, `c-ip`, asn, `cs(User-Agent)`
| sort origin_requests desc
| limit 50
```

Hits and misses per hour on those paths:

```text
filter `cs-uri-stem` like /^\/v1\/(areas\/|metadata)/
| stats count(*) as requests by bin(1h) as hour, `x-edge-detailed-result-type`
| sort hour desc
```

On a hit `origin-fbl` should only be `-`, and the origin-request query relies on it. On the first full day (to 2026-12-13 15:08 UTC) all 40,713 hits had `-`. If hits ever have a value there, add ``and `x-edge-detailed-result-type` != "Hit"`` to that query's filter. The check:

```text
filter `x-edge-detailed-result-type` = "Hit"
| stats count(*) as hits by `origin-fbl`
| sort hits desc
| limit 5
```

From the shell (the last 24 hours):

```bash
QID="$(aws logs start-query --profile chronas-prod --region us-east-1 --log-group-name chronas-api-edge-access \
  --start-time "$(($(date +%s) - 86400))" --end-time "$(date +%s)" \
  --query-string 'stats count(*) as requests by bin(1h) as hour, `c-ip`, asn, `cs(User-Agent)` | sort requests desc | limit 50' \
  --query queryId --output text)"
sleep 10
aws logs get-query-results --profile chronas-prod --region us-east-1 --query-id "$QID"
```

#### Record size

CloudFront delivers 750 bytes per request at no charge; bytes beyond that are billed (see **Cost** above). Over a day of records (step 4 of the steps above):

```text
stats count(*) as records, avg(strlen(@message)) as avg_bytes, pct(strlen(@message), 99) as p99_bytes, max(strlen(@message)) as max_bytes
```

The records over 750 bytes, how many bytes they are over in total, and the fields the client sets:

```text
filter strlen(@message) > 750
| stats count(*) as over_records, sum(strlen(@message) - 750) as over_bytes, avg(strlen(`cs(User-Agent)`)) as ua_len, avg(strlen(`cs(Referer)`)) as ref_len, avg(strlen(`cs-uri-query`)) as query_len
```

If `avg_bytes` comes near 750, or `p99_bytes` is far above it, drop `cs(Referer)` from `EDGE_LOG_FIELDS` and run `./edge-logs.sh enable --apply --confirm "enable edge logs"` again, which updates the fields of the delivery in place. On the first full day (2026-12-13) neither was the case: see **Cost** above.

## HTTP/2 to the origin

Since 2026-12-07 the origin has `OriginHttpVersion: http2` ([#241](https://github.com/Chronasorg/chronas-api/issues/241)): CloudFront offers HTTP/2 to the Web Function endpoint and falls back to HTTP/1.1 when the endpoint doesn't accept it. No charge either way. On 2026-12-07 the endpoint accepted only HTTP/1.1, so nothing changed yet (time to first byte of uncached requests was the same before and after); it takes effect by itself when Lambda adds HTTP/2. Check with:

```bash
echo | openssl s_client -alpn h2,http/1.1 -connect qsysmsjd39s9mwkf.1p2.lambda-web.eu-west-1.on.aws:443 2>/dev/null | grep ALPN
```

- Every render sets the field, so `apply-cloudfront.sh` keeps it, and after an apply it checks that CloudFront stored it.
- An `UpdateDistribution` that leaves the field out puts the origin back on HTTP/1.1. An AWS CLI from before 2026-11-23 doesn't know the field and drops it from snapshots, so `snapshot.sh` (and with it apply and restore) refuses such a CLI. 2.42.2 knows it; both workflows pin that version.
- Restoring a snapshot from before 2026-12-07 puts the origin back on HTTP/1.1, which is harmless; the next apply sets HTTP/2 again.

## Status

The cutover is done (2026-10-13); see [docs/WEB_FUNCTION_CUTOVER.md](../../docs/WEB_FUNCTION_CUTOVER.md). API Gateway is retired, so there is no DNS rollback target any more.
