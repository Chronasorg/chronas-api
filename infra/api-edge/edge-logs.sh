#!/usr/bin/env bash
# Access logs of the API distribution (CloudFront standard logging v2) in
# CloudWatch Logs, and the retention of the Web Function's own log groups.
#   ./edge-logs.sh [status]
#   ./edge-logs.sh enable [--apply --confirm "enable edge logs"]
#   ./edge-logs.sh disable [--delete-log-group] [--apply --confirm "disable edge logs"]
#
# enable (names and fields in constants.sh, EDGE_LOG_*), each step only when
# it isn't in place yet, so a second run changes nothing:
#  - log group us-east-1:chronas-api-edge-access, kept 30 days, tag app=chronas;
#  - delivery source chronas-api-edge (E1KTIK2H0W8J2Q, ACCESS_LOGS) and delivery
#    destination chronas-api-edge-access (that log group, JSON records);
#  - the delivery between them with EDGE_LOG_FIELDS; a delivery with other
#    fields gets them in place (update-delivery-configuration);
#  - WEB_LOG_RETENTION_DAYS (30) on the Web Function log groups (eu-west-1).
# disable deletes the delivery, then the source and the destination. The log
# group stays and expires by its retention, unless --delete-log-group; the Web
# Function retention stays too.
# enable and disable snapshot the delivery state first (backup_dir). Neither
# touches the distribution config or any response. CloudFront starts or stops
# delivering within minutes, at most 12 hours.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
parse_common_args "$@"

USAGE='usage: edge-logs.sh [status|enable|disable [--delete-log-group]] [--apply --confirm "<phrase>"]'
ACTION=""
DELETE_LOG_GROUP=no
for arg in "${ARGS[@]+"${ARGS[@]}"}"; do
  case "$arg" in
    status|enable|disable)
      [[ -z "$ACTION" ]] || die "one action at a time; $USAGE"
      ACTION="$arg" ;;
    --delete-log-group) DELETE_LOG_GROUP=yes ;;
    *) die "unknown argument $arg; $USAGE" ;;
  esac
done
ACTION="${ACTION:-status}"
[[ "$DELETE_LOG_GROUP" == no || "$ACTION" == disable ]] || die "--delete-log-group goes with disable; $USAGE"
[[ "$APPLY" == no || "$ACTION" != status ]] || die "status changes nothing; $USAGE"
require_identity

US=(--region "$EDGE_LOG_REGION")
EU=(--region "$REGION")
LOG_GROUP_ARN="arn:aws:logs:${EDGE_LOG_REGION}:${ACCOUNT_ID}:log-group:${EDGE_LOG_GROUP}"
WEB_GROUPS=("$WEB_LOG_GROUP" "$WEB_LOG_GROUP.local")
FIELDS_JSON="$(printf '%s\n' "${EDGE_LOG_FIELDS[@]}" | jq -R . | jq -sc .)"

# The current state, read-only.
SOURCES="$(aws_cli logs describe-delivery-sources "${US[@]}" --output json)"
DESTINATIONS="$(aws_cli logs describe-delivery-destinations "${US[@]}" --output json)"
DELIVERIES="$(aws_cli logs describe-deliveries "${US[@]}" --output json)"
EDGE_GROUPS="$(aws_cli logs describe-log-groups "${US[@]}" --log-group-name-prefix "$EDGE_LOG_GROUP" --output json)"
WEB_GROUPS_JSON="$(aws_cli logs describe-log-groups "${EU[@]}" --log-group-name-prefix "$WEB_LOG_GROUP" --output json)"

pick() { jq -c --arg name "$2" "[$1 | select(.name == \$name)][0] // empty"; }
SOURCE="$(pick '.deliverySources[]?' "$EDGE_LOG_SOURCE_NAME" <<< "$SOURCES")"
DESTINATION="$(pick '.deliveryDestinations[]?' "$EDGE_LOG_DESTINATION_NAME" <<< "$DESTINATIONS")"
DELIVERY="$(jq -c --arg name "$EDGE_LOG_SOURCE_NAME" '[.deliveries[]? | select(.deliverySourceName == $name)][0] // empty' <<< "$DELIVERIES")"
LOG_GROUP="$(jq -c --arg name "$EDGE_LOG_GROUP" '[.logGroups[]? | select(.logGroupName == $name)][0] // empty' <<< "$EDGE_GROUPS")"
# CloudFront allows one delivery source per distribution and log type.
OTHER_SOURCES="$(jq -r --arg arn "$DISTRIBUTION_ARN" --arg name "$EDGE_LOG_SOURCE_NAME" \
  '[.deliverySources[]? | select((.resourceArns // []) | any(. == $arn)) | select(.name != $name) | .name] | join(", ")' <<< "$SOURCES")"
DESTINATION_ARN="$(jq -r '.arn // empty' <<< "${DESTINATION:-null}")"
DELIVERY_ID="$(jq -r '.id // empty' <<< "${DELIVERY:-null}")"
retention_of() { jq -r --arg name "$1" '[.logGroups[]? | select(.logGroupName == $name)][0] | if . == null then "missing" else (.retentionInDays // "never" | tostring) end'; }

show() {
  log "Edge access logs of $DISTRIBUTION_ID ($EDGE_LOG_REGION):"
  if [[ -n "$SOURCE" ]]; then
    log "  delivery source $EDGE_LOG_SOURCE_NAME: $(jq -r '"\(.logType) of \((.resourceArns // []) | join(", "))"' <<< "$SOURCE")"
  else
    log "  delivery source $EDGE_LOG_SOURCE_NAME: none"
  fi
  [[ -z "$OTHER_SOURCES" ]] || log "  other delivery sources of the distribution: $OTHER_SOURCES"
  if [[ -n "$DESTINATION" ]]; then
    log "  delivery destination $EDGE_LOG_DESTINATION_NAME: $(jq -r '"\(.outputFormat // "?") records to \(.deliveryDestinationConfiguration.destinationResourceArn // "?")"' <<< "$DESTINATION")"
  else
    log "  delivery destination $EDGE_LOG_DESTINATION_NAME: none"
  fi
  if [[ -n "$DELIVERY" ]]; then
    local fields="fields differ from EDGE_LOG_FIELDS"
    [[ "$(jq -c '.recordFields // []' <<< "$DELIVERY")" != "$FIELDS_JSON" ]] || fields="the ${#EDGE_LOG_FIELDS[@]} fields of EDGE_LOG_FIELDS"
    log "  delivery: $DELIVERY_ID, $fields"
  else
    log "  delivery: none (nothing is logged)"
  fi
  if [[ -n "$LOG_GROUP" ]]; then
    log "  log group $EDGE_LOG_GROUP: $(jq -r '"\(if .retentionInDays then "\(.retentionInDays) days" else "no expiry" end), \(.storedBytes // 0) bytes stored, class \(.logGroupClass // "STANDARD")"' <<< "$LOG_GROUP")"
  else
    log "  log group $EDGE_LOG_GROUP: none"
  fi
  log "Web Function log groups ($REGION):"
  local group
  for group in "${WEB_GROUPS[@]}"; do
    log "  $group: retention $(retention_of "$group" <<< "$WEB_GROUPS_JSON") days (target $WEB_LOG_RETENTION_DAYS)"
  done
}

# Snapshot of the delivery state before a change (no secrets in it).
snapshot() {
  local dir
  dir="$(backup_dir edge-logs)"
  printf '%s\n' "$SOURCES" > "$dir/delivery-sources.json"
  printf '%s\n' "$DESTINATIONS" > "$dir/delivery-destinations.json"
  printf '%s\n' "$DELIVERIES" > "$dir/deliveries.json"
  printf '%s\n' "$EDGE_GROUPS" > "$dir/edge-log-group.json"
  printf '%s\n' "$WEB_GROUPS_JSON" > "$dir/web-log-groups.json"
  log "Snapshot written to $dir"
}

STEPS=()
plan() { STEPS+=("$1"); log "  - $2"; }

plan_enable() {
  [[ -z "$OTHER_SOURCES" ]] || die "the distribution already has the delivery source $OTHER_SOURCES (one per distribution); remove it first"
  if [[ -n "$SOURCE" ]] && ! jq -e --arg arn "$DISTRIBUTION_ARN" '.logType == "ACCESS_LOGS" and ((.resourceArns // []) | any(. == $arn))' <<< "$SOURCE" >/dev/null; then
    die "delivery source $EDGE_LOG_SOURCE_NAME is not the ACCESS_LOGS of $DISTRIBUTION_ID; inspect it"
  fi
  if [[ -n "$DESTINATION" ]] && ! jq -e --arg arn "$LOG_GROUP_ARN" --arg format "$EDGE_LOG_FORMAT" \
      '.outputFormat == $format and .deliveryDestinationConfiguration.destinationResourceArn == $arn' <<< "$DESTINATION" >/dev/null; then
    die "delivery destination $EDGE_LOG_DESTINATION_NAME differs (its output format is fixed when it is created); run disable first"
  fi
  if [[ -n "$DELIVERY" && "$(jq -r '.deliveryDestinationArn' <<< "$DELIVERY")" != "$DESTINATION_ARN" ]]; then
    die "delivery $DELIVERY_ID goes to $(jq -r '.deliveryDestinationArn' <<< "$DELIVERY"); run disable first"
  fi
  log "Plan:"
  [[ -n "$LOG_GROUP" ]] || plan log-group "create log group $EDGE_LOG_GROUP in $EDGE_LOG_REGION (tag app=chronas)"
  [[ "$(jq -r '.retentionInDays // "never"' <<< "${LOG_GROUP:-null}")" == "$EDGE_LOG_RETENTION_DAYS" ]] \
    || plan log-group-retention "keep $EDGE_LOG_GROUP $EDGE_LOG_RETENTION_DAYS days"
  [[ -n "$SOURCE" ]] || plan source "create delivery source $EDGE_LOG_SOURCE_NAME: ACCESS_LOGS of $DISTRIBUTION_ARN"
  [[ -n "$DESTINATION" ]] || plan destination "create delivery destination $EDGE_LOG_DESTINATION_NAME: $EDGE_LOG_FORMAT records to $LOG_GROUP_ARN"
  if [[ -z "$DELIVERY" ]]; then
    plan delivery "create the delivery $EDGE_LOG_SOURCE_NAME -> $EDGE_LOG_DESTINATION_NAME with ${#EDGE_LOG_FIELDS[@]} fields: ${EDGE_LOG_FIELDS[*]}"
  elif [[ "$(jq -c '.recordFields // []' <<< "$DELIVERY")" != "$FIELDS_JSON" ]]; then
    plan delivery-fields "set the fields of delivery $DELIVERY_ID to: ${EDGE_LOG_FIELDS[*]}"
  fi
  local group
  for group in "${WEB_GROUPS[@]}"; do
    case "$(retention_of "$group" <<< "$WEB_GROUPS_JSON")" in
      "$WEB_LOG_RETENTION_DAYS") ;;
      missing) die "log group $group doesn't exist in $REGION" ;;
      *) plan "web-retention:$group" "keep $group $WEB_LOG_RETENTION_DAYS days" ;;
    esac
  done
}

plan_disable() {
  log "Plan:"
  [[ -z "$DELIVERY" ]] || plan delete-delivery "delete delivery $DELIVERY_ID (CloudFront stops logging)"
  [[ -z "$SOURCE" ]] || plan delete-source "delete delivery source $EDGE_LOG_SOURCE_NAME"
  if [[ -n "$DESTINATION" ]]; then
    local others
    others="$(jq -r --arg arn "$DESTINATION_ARN" --arg name "$EDGE_LOG_SOURCE_NAME" \
      '[.deliveries[]? | select(.deliveryDestinationArn == $arn and .deliverySourceName != $name) | .id] | join(", ")' <<< "$DELIVERIES")"
    [[ -z "$others" ]] || die "delivery destination $EDGE_LOG_DESTINATION_NAME is also used by $others; inspect it"
    plan delete-destination "delete delivery destination $EDGE_LOG_DESTINATION_NAME"
  fi
  if [[ "$DELETE_LOG_GROUP" == yes && -n "$LOG_GROUP" ]]; then
    plan delete-log-group "delete log group $EDGE_LOG_GROUP and the logs in it"
  elif [[ -n "$LOG_GROUP" ]]; then
    log "  (log group $EDGE_LOG_GROUP stays and expires by its retention; --delete-log-group deletes it)"
  fi
}

run_step() {
  case "$1" in
    log-group) aws_cli logs create-log-group "${US[@]}" --log-group-name "$EDGE_LOG_GROUP" --tags app=chronas ;;
    log-group-retention)
      aws_cli logs put-retention-policy "${US[@]}" --log-group-name "$EDGE_LOG_GROUP" --retention-in-days "$EDGE_LOG_RETENTION_DAYS" ;;
    source)
      aws_cli logs put-delivery-source "${US[@]}" --name "$EDGE_LOG_SOURCE_NAME" --resource-arn "$DISTRIBUTION_ARN" \
        --log-type ACCESS_LOGS --tags app=chronas --query deliverySource.arn --output text >&2 ;;
    destination)
      DESTINATION_ARN="$(aws_cli logs put-delivery-destination "${US[@]}" --name "$EDGE_LOG_DESTINATION_NAME" \
        --output-format "$EDGE_LOG_FORMAT" --delivery-destination-configuration "destinationResourceArn=$LOG_GROUP_ARN" \
        --tags app=chronas --query deliveryDestination.arn --output text)"
      log "Delivery destination: $DESTINATION_ARN" ;;
    delivery)
      [[ -n "$DESTINATION_ARN" ]] || die "no delivery destination ARN"
      DELIVERY_ID="$(aws_cli logs create-delivery "${US[@]}" --delivery-source-name "$EDGE_LOG_SOURCE_NAME" \
        --delivery-destination-arn "$DESTINATION_ARN" --record-fields "${EDGE_LOG_FIELDS[@]}" --tags app=chronas \
        --query delivery.id --output text)"
      log "Delivery: $DELIVERY_ID" ;;
    delivery-fields) aws_cli logs update-delivery-configuration "${US[@]}" --id "$DELIVERY_ID" --record-fields "${EDGE_LOG_FIELDS[@]}" ;;
    web-retention:*)
      aws_cli logs put-retention-policy "${EU[@]}" --log-group-name "${1#web-retention:}" --retention-in-days "$WEB_LOG_RETENTION_DAYS" ;;
    delete-delivery) aws_cli logs delete-delivery "${US[@]}" --id "$DELIVERY_ID" ;;
    delete-source) aws_cli logs delete-delivery-source "${US[@]}" --name "$EDGE_LOG_SOURCE_NAME" ;;
    delete-destination) aws_cli logs delete-delivery-destination "${US[@]}" --name "$EDGE_LOG_DESTINATION_NAME" ;;
    delete-log-group) aws_cli logs delete-log-group "${US[@]}" --log-group-name "$EDGE_LOG_GROUP" ;;
    *) die "unknown step $1" ;;
  esac
}

show
case "$ACTION" in
  status) exit 0 ;;
  enable) plan_enable; PHRASE="enable edge logs" ;;
  disable) plan_disable; PHRASE="disable edge logs" ;;
esac
if [[ ${#STEPS[@]} -eq 0 ]]; then
  log "Nothing to change."
  exit 0
fi
snapshot
if confirmed "$PHRASE"; then
  for step in "${STEPS[@]}"; do run_step "$step"; done
  if [[ "$ACTION" == enable ]]; then
    log "Done. Records arrive within minutes (at most 12 hours):"
    log "  aws logs tail $EDGE_LOG_GROUP --region $EDGE_LOG_REGION --profile $PROFILE --since 15m"
    log "A day later, check the record size (bytes beyond 750 per request are billed): infra/api-edge/README.md#record-size"
  else
    log "Done. CloudFront stops delivering within minutes (at most 12 hours)."
  fi
fi
