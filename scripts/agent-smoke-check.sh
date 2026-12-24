#!/usr/bin/env bash
# Post-deploy smoke check for the agent service. With `--agent-only`, i.e. on
# the candidate, it asks the model one real question (agent-question-check.sh),
# which costs less than a cent. The other chat checks stop at CORS and request
# validation. Without `--agent-only` it never calls the model.
# MCP is checked both on the agent's URL and on the site's domain, through the
# Firebase Hosting `/mcp` rewrite, unless `--agent-only`: a revision deployed
# with no traffic (its tag URL) isn't what the rewrite reaches yet.
# The deep health check runs with `--agent-only` only: on the live URL anyone
# can use up its rate limit, and a 429 there would roll a good deploy back. The
# anonymous Firestore read also runs with `--agent-only` only: it checks the
# project and not the revision, so once, before traffic moves, is enough.
# Usage: scripts/agent-smoke-check.sh <agent-url> <site-origin>
#        scripts/agent-smoke-check.sh --agent-only <agent-url> <site-origin> <gcp-project>
set -uo pipefail

candidate=false
if [[ "${1:-}" == --agent-only ]]; then candidate=true; shift; fi
usage="usage: agent-smoke-check.sh <agent-url> <site-origin>, or --agent-only <agent-url> <site-origin> <gcp-project>"
agent="${1:?$usage}"
agent="${agent%/}"
origin="${2:?$usage}"
$candidate && project="${3:?$usage}"
# Tests point it at a stub.
firestore="${FIRESTORE_URL:-https://firestore.googleapis.com}"
tools=(get_profile get_experience get_projects get_stack get_contact)
failures=0

# retry CMD...: runs CMD up to 5 times, 10 s apart (covers a cold start).
retry() {
  local attempt
  for attempt in 1 2 3 4 5; do
    "$@" && return 0
    [[ $attempt -lt 5 ]] && sleep "${CHECK_RETRY_DELAY:-10}"
  done
  return 1
}

check_health() {
  local body
  body=$(curl -fsS --max-time 20 "$agent/health") || { echo "  /health is down"; return 1; }
  [[ "$body" == '{"status":"ok"}' ]] || { echo "  /health answered $body"; return 1; }
}

# /health?deep=1: the revision reads the store and has its required config,
# so one whose guarded routes would all answer 503 fails here. Any status but
# 200 fails it (a 429 too: the check allows a few a minute, per instance, and
# the candidate's tag URL is fresh and short-lived). Candidate only.
check_deep_health() {
  local response status body
  response=$(curl -sS --max-time 20 -w '\n%{http_code}' "$agent/health?deep=1") ||
    { echo "  /health?deep=1 is down"; return 1; }
  status=$(tail -n 1 <<<"$response")
  body=$(sed '$d' <<<"$response")
  [[ "$status" == 200 && "$body" == '{"status":"ok"}' ]] ||
    { echo "  /health?deep=1 answered $status $body (the reason is in the revision's logs)"; return 1; }
}

# mcp_lists_tools URL: URL answers MCP tools/list with the five tools.
mcp_lists_tools() {
  local body tool
  body=$(curl -fsS --max-time 20 "$1" \
    -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}') || { echo "  $1 tools/list failed"; return 1; }
  for tool in "${tools[@]}"; do
    grep -q "\"name\":\"$tool\"" <<<"$body" || { echo "  $1 doesn't list $tool"; return 1; }
  done
}

check_mcp_tools() { mcp_lists_tools "$agent/mcp"; }

check_site_mcp_tools() { mcp_lists_tools "${origin%/}/mcp"; }

# get_contact gives out the address from the CONTACT_EMAIL secret. Checks it's
# there and address-shaped, and never prints it: Actions logs are public.
check_contact_email() {
  local body
  body=$(curl -fsS --max-time 20 "$agent/mcp" \
    -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_contact","arguments":{}}}') ||
    { echo "  get_contact call failed"; return 1; }
  grep -qE '"structuredContent":\{[^}]*"email":"[^"@[:space:]]+@[^"@[:space:]]+\.[^"@[:space:]]+"' <<<"$body" ||
    { echo "  get_contact returns no email (is the CONTACT_EMAIL secret set?)"; return 1; }
}

check_chat_cors() {
  local allowed
  allowed=$(curl -sS --max-time 20 -o /dev/null -D - -X OPTIONS "$agent/chat" \
    -H "origin: $origin" -H 'access-control-request-method: POST' \
    -H 'access-control-request-headers: content-type' |
    tr -d '\r' | awk -F': ' 'tolower($1) == "access-control-allow-origin" { print $2 }')
  [[ "$allowed" == "$origin" ]] || { echo "  /chat doesn't allow $origin (got '$allowed')"; return 1; }
}

# /stats: the weekly usage JSON, readable from any origin (reads Firestore; writes only its rate limit).
check_stats() {
  local response allowed body
  response=$(curl -fsS --max-time 20 -D - -H "origin: $origin" "$agent/stats" | tr -d '\r') ||
    { echo "  /stats failed"; return 1; }
  allowed=$(awk -F': ' 'tolower($1) == "access-control-allow-origin" { print $2 }' <<<"$response")
  [[ "$allowed" == "*" ]] || { echo "  /stats doesn't allow any origin (got '$allowed')"; return 1; }
  body=$(tail -n 1 <<<"$response")
  grep -q '"current":{"week":"' <<<"$body" && grep -q '"previous":{"week":"' <<<"$body" ||
    { echo "  /stats answered $body"; return 1; }
}

check_chat_validation() {
  local status
  status=$(curl -sS --max-time 20 -o /dev/null -w '%{http_code}' "$agent/chat" \
    -H 'content-type: application/json' -d '{"messages":[]}')
  [[ "$status" == 400 ]] || { echo "  /chat answered $status to an invalid request, expected 400"; return 1; }
}

# An earlier answer without its signature is refused before the chat runs:
# the revision signs answers (and has its signing key, or it wouldn't start).
check_chat_signed_answers() {
  local body
  body=$(curl -sS --max-time 20 -w '\n%{http_code}' "$agent/chat" -H 'content-type: application/json' \
    -d '{"messages":[{"role":"user","content":"Hi"},{"role":"assistant","content":"Hello."},{"role":"user","content":"Hi"}]}')
  [[ "$(tail -n 1 <<<"$body")" == 400 ]] && grep -q 'signature' <<<"$body" ||
    { echo "  /chat didn't refuse an unsigned earlier answer"; return 1; }
}

# An anonymous read of the project's Firestore is refused. It asks for one
# document's name in a collection the agent writes to, without its fields, and
# throws the answer away: Actions logs are public.
check_firestore_closed() {
  local status
  status=$(curl -sS --max-time 20 -o /dev/null -w '%{http_code}' \
    "$firestore/v1/projects/$project/databases/(default)/documents/usage?pageSize=1&mask.fieldPaths=__name__")
  case "$status" in
    403) ;;
    200) echo "  Firestore allowed an anonymous read (look at the project's published rules)"; return 1 ;;
    000 | 429 | 5??) echo "  couldn't reach Firestore ($status): this says nothing about its rules"; return 1 ;;
    *) echo "  Firestore answered $status to an anonymous read, expected 403"; return 1 ;;
  esac
}

checks=(check_health)
$candidate && checks+=(check_deep_health check_firestore_closed)
checks+=(check_mcp_tools check_contact_email check_stats check_chat_cors check_chat_validation
  check_chat_signed_answers)
$candidate || checks+=(check_site_mcp_tools)

# report NAME CMD...: runs CMD and prints its result under NAME.
report() {
  local name="$1"
  shift
  if "$@"; then echo "ok    $name"; else echo "FAIL  $name"; failures=$((failures + 1)); fi
}

for check in "${checks[@]}"; do report "$check" retry "$check"; done
# Outside `retry`: it makes its own three tries.
$candidate && report check_question "$(dirname "${BASH_SOURCE[0]}")/agent-question-check.sh" "$agent"

if (( failures )); then
  echo "::error::agent smoke check failed ($failures check(s))"
  exit 1
fi
