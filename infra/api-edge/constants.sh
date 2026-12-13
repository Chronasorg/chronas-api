# Shared constants for infra/api-edge. Sourced, not executed.
# Values from read-only inspection on 2026-10-13
# (docs/API_CLOUDFRONT_WEB_FUNCTIONS_PLAN.md §4.4). Scripts check the live
# state against these and refuse to act on drift.

ACCOUNT_ID="937826731833"
REGION="eu-west-1"
PROFILE="${AWS_EDGE_PROFILE:-chronas-prod}"

DISTRIBUTION_ID="E1KTIK2H0W8J2Q"
DISTRIBUTION_DOMAIN="d24mkpax7rmotx.cloudfront.net"
DISTRIBUTION_ARN="arn:aws:cloudfront::${ACCOUNT_ID}:distribution/${DISTRIBUTION_ID}"
CERTIFICATE_ARN="arn:aws:acm:us-east-1:${ACCOUNT_ID}:certificate/b9685497-6e5f-4965-ab54-7f1ea1aee8ec"

HOSTED_ZONE_ID="Z005461139KF8GDMY491N"
RECORD_NAME="api.chronas.org."

ALARM_TOPIC_ARN="arn:aws:sns:${REGION}:${ACCOUNT_ID}:CloudWatch_Alarm_aumannjoachim"

TEST_DISTRIBUTION_COMMENT="chronas-api P3 throwaway test distribution (delete after use)"

# Lambda Web Function (plan §5, INF-2). Needs AWS CLI >= 2.37.13 for
# `aws lambda-web`; set AWS_WEB_CLI to its path if the default `aws` is older.
WEB_FUNCTION_NAME="chronas-api"
WEB_ENDPOINT_NAME="prod"
WEB_FUNCTION_ARN="arn:aws:lambda:${REGION}:${ACCOUNT_ID}:web-function/${WEB_FUNCTION_NAME}"
WEB_ROLE_NAME="chronas-api-web-function-role"
WEB_ARTIFACT_BUCKET="chronas-lambda-web-artifacts"
WEB_OAC_NAME="chronas-api-web-oac"
WEB_LOG_GROUP="/aws/lambda/web/${WEB_FUNCTION_NAME}"
# Kept 30 days (3 before 2026-12): edge-logs.sh enable and web-function.sh
# provision put this on the log group and on its .local twin. Warnings and
# errors only, about 0.1 MB per group and 3 days in 2026-12, so the longer
# retention costs nothing measurable.
WEB_LOG_RETENTION_DAYS=30
# Endpoint maxEnvironments (2 is the minimum). Under continuous traffic Lambda
# keeps about this many environments running, each billed for its memory.
# 10 since 2026-10-28, kept after a 24-hour test (2026-11-04): ~2.9 environments,
# 0 capacity 429s; at 2 they came almost daily.
WEB_MAX_ENVIRONMENTS=10
SECRET_ARN="arn:aws:secretsmanager:${REGION}:${ACCOUNT_ID}:secret:/chronas/secrets-YDUZQG"

# CloudFront standard logging (v2) of DISTRIBUTION_ID into CloudWatch Logs
# (edge-logs.sh). CloudFront delivers its logs through us-east-1, and its log
# group names may only contain letters, digits, "_" and "-".
EDGE_LOG_REGION="us-east-1"
EDGE_LOG_GROUP="chronas-api-edge-access"
EDGE_LOG_RETENTION_DAYS=30
EDGE_LOG_SOURCE_NAME="chronas-api-edge"
EDGE_LOG_DESTINATION_NAME="chronas-api-edge-access"
# Fixed when the destination is created.
EDGE_LOG_FORMAT="json"
# The fields of each record: who asked (c-ip, asn, c-country, user agent,
# referer), what (method, path, query, status, bytes, time) and whether the
# edge answered or the origin did (x-edge-detailed-result-type, origin-fbl).
# CloudFront delivers 750 bytes of logs per request to CloudWatch Logs at no
# charge and bills bytes beyond that as CloudWatch Logs ingestion ($0.50/GB in
# 2026-12). The client sets the path, query, user agent and referer, so long
# ones go over. Measured on the first full day (2026-12-13): 533 bytes on
# average, 703 at p99, 0.09% of the records over 750 (long user agents), and
# cs(Referer) 22 bytes on average. After changing the fields, check the sizes
# again (README.md, Record size; typical records are tested in
# server/tests/integration/api-edge-logs.test.js) and drop cs(Referer) if they
# come near 750. No cookies.
EDGE_LOG_FIELDS=("timestamp(ms)" c-ip asn c-country cs-method cs-uri-stem cs-uri-query sc-status sc-bytes time-taken
  x-edge-location x-edge-detailed-result-type "cs(User-Agent)" "cs(Referer)" origin-fbl)
