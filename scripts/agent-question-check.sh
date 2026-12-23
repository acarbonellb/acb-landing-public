#!/usr/bin/env bash
# Asks the agent one real question, to know that it reaches the model: a wrong
# key or a retired model id passes every other check. It spends like a
# visitor's question and is left out of the usage stats (the check question's
# header, docs/chat-contract.md).
# Never prints the answer or any other part of a body, as Actions logs are
# public.
# Usage: scripts/agent-question-check.sh <agent-url>
# Exits 0 if the agent answered, and also, with a warning, if one of our own
# limits refused the first try: that says nothing about the model. After a
# failed try such a refusal is one more try without an answer, so it can't hide
# the failure. Exits 1 if none of three tries got an answer.
set -uo pipefail

agent="${1:?usage: agent-question-check.sh <agent-url>}"
agent="${agent%/}"
question='{"messages":[{"role":"user","content":"Which technologies does Alberto work with?"}]}'
tries=3

# verdict BODY: how an event stream ended, as one of the words below and never
# as text from the stream.
verdict() {
  sed -n 's/^data: *//p' <<<"$1" | jq -rs '
    (map(select(.type == "text").delta) | join("")) as $answer |
    if any(.[]; .type == "error") then
      (first(.[] | select(.type == "error")).code | tostring) as $code |
      if any("internal", "unavailable"; . == $code) then "error_\($code)" else "error_other" end
    elif last.type != "done" then "no_done"
    elif ($answer | test("\\S")) then "answered"
    else "empty" end' 2>/dev/null
}

# closed_by BODY: which limit closed the chat, for a 503 that says when it
# reopens. Fails for any other.
closed_by() {
  jq -er 'if (.error.resetsAt | type) != "string" then empty
    elif .error.code == "daily_budget_reached" then "closed for today"
    else "spend cap reached" end' <<<"$1" 2>/dev/null
}

# rate_limited BODY: a 429 is the agent's own, not Cloud Run's or a proxy's.
rate_limited() {
  jq -e '.error.code == "rate_limited"' <<<"$1" >/dev/null 2>&1
}

# inconclusive REASON: one of our own limits refused the try. On the first, it
# ends the check, passed with a warning. Later ones only follow a failed try.
inconclusive() {
  (( try == 1 )) || { echo "  one of our own limits refused the question ($1)"; return 1; }
  echo "::warning::the question to the agent is inconclusive ($1): it didn't get to the model"
  exit 0
}

# ask: one try. Answers 0 if the agent answered, else 1, and says why.
ask() {
  local response curl_exit status body limit
  response=$(curl -sS --max-time "${QUESTION_TIMEOUT:-60}" -w '\n%{http_code}' "$agent/chat" \
    -H 'content-type: application/json' -H 'x-check-question: 1' -d "$question")
  curl_exit=$?
  status="${response##*$'\n'}"
  body="${response%$'\n'*}"
  case "$status" in
    200) ;;
    000) echo "  couldn't reach /chat"; return 1 ;;
    429)
      rate_limited "$body" && { inconclusive "rate limited"; return 1; }
      echo "  /chat answered a 429 that isn't the agent's"
      return 1
      ;;
    503)
      limit=$(closed_by "$body") && { inconclusive "$limit"; return 1; }
      echo "  /chat answered 503 with no reopening time"
      return 1
      ;;
    *) echo "  /chat answered $status, expected a stream"; return 1 ;;
  esac
  (( curl_exit == 0 )) || { echo "  the stream didn't end (curl exit code $curl_exit)"; return 1; }
  case "$(verdict "$body")" in
    answered) return 0 ;;
    empty) echo "  the stream ended with an empty answer" ;;
    no_done) echo "  the stream ended without a done event" ;;
    error_internal) echo "  the stream ended in an error event (internal): the reason is in the agent's logs, as chat_failed" ;;
    error_unavailable) echo "  the stream ended in an error event (unavailable): the model is overloaded, unreachable or over its spend limit" ;;
    error_other) echo "  the stream ended in an error event with an unknown code" ;;
    *) echo "  couldn't read the stream" ;;
  esac
  return 1
}

for (( try = 1; try <= tries; try++ )); do
  (( try == 1 )) || sleep "${CHECK_RETRY_DELAY:-10}"
  ask && { echo "  the agent answered"; exit 0; }
done
echo "::error::the agent didn't answer a question in $tries tries"
exit 1
