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
