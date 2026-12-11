#!/usr/bin/env bash
# Create, or check, the edge policies named in edge-config.mjs: the two cache
# policies of plan §6 (POLICY_SPECS: ChronasApiDynamicV3, ChronasApiPublicV4)
# and the response headers policy (RESPONSE_HEADERS_POLICY_SPEC:
# ChronasApiResponseHeadersV1).
# Existing policies are never modified: if one differs from its spec the
# script stops, so a spec change gets a new name. ChronasApiPublicV3, the
# public policy before V4, stays as it is. Creating a policy changes no
# distribution: apply-cloudfront.sh attaches it.
#   ./policies.sh [--apply --confirm "create edge policies"]
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
parse_common_args "$@"
[[ ${#ARGS[@]} -eq 0 ]] || die "unknown argument ${ARGS[0]}"
require_identity

missing=()
for spec in dynamic public; do
  name="$(policy_name "$spec")"
  id="$(policy_id_by_name "$name")"
  if [[ -n "$id" ]]; then
    check_policy "$id" "$spec"
    log "$name exists: $id"
  else
    missing+=("$spec")
    log "$name is missing"
  fi
done

headers_name="$(response_headers_policy_name)"
headers_id="$(response_headers_policy_id_by_name "$headers_name")"
if [[ -n "$headers_id" ]]; then
  check_response_headers_policy "$headers_id"
  log "$headers_name exists: $headers_id"
else
  missing+=(response-headers)
  log "$headers_name is missing; it would be created as:"
  edge_config response-headers-policy-spec >&2
fi

if [[ ${#missing[@]} -eq 0 ]]; then
  log "All policies exist and match their specs."
elif confirmed "create edge policies"; then
  for spec in "${missing[@]}"; do
    tmp="$(mktemp)"
    if [[ "$spec" == response-headers ]]; then
      edge_config response-headers-policy-spec > "$tmp"
      aws_cli cloudfront create-response-headers-policy --response-headers-policy-config "file://$tmp" \
        --query 'ResponseHeadersPolicy.Id' --output text
    else
      edge_config policy-spec "$spec" > "$tmp"
      aws_cli cloudfront create-cache-policy --cache-policy-config "file://$tmp" --query 'CachePolicy.Id' --output text
    fi
    rm -f "$tmp"
  done
fi
