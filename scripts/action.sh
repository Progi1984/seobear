#!/usr/bin/env bash
# Runs seobear for action.yml. Inputs come from the environment: they are never run as shell code.
set -euo pipefail

seobear() { node "$GITHUB_ACTION_PATH/dist/index.js" "$@"; }

# GitHub does not enforce mandatory inputs.
if [ -z "${SEOBEAR_URL:-}" ]; then
  echo '::error title=seobear::The "url" input is empty'
  exit 2
fi

args=("$SEOBEAR_COMMAND" "$SEOBEAR_URL")
option='^(--[a-z-]+)[[:space:]]+(.+)$'
while IFS= read -r line; do
  # Spaces and Windows line breaks around the value are not part of it.
  line="${line#"${line%%[![:space:]]*}"}"
  line="${line%"${line##*[![:space:]]}"}"
  if [[ "$line" =~ $option ]]; then
    args+=("${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}")
  elif [ -n "$line" ]; then
    args+=("$line")
  fi
done <<< "${SEOBEAR_ARGS:-}"

if [ "${SEOBEAR_SUMMARY:-true}" != true ]; then
  seobear "${args[@]}"
  exit
fi

# Some commands, such as doctor:https, only print their result.
help="$(seobear "$SEOBEAR_COMMAND" --help 2>/dev/null || true)"
case "$help" in
  *--report*) args+=(--report "markdown=$GITHUB_STEP_SUMMARY") ;;
esac

output="$(mktemp)"
trap 'rm -f "$output"' EXIT
code=0
seobear "${args[@]}" 2>&1 | tee "$output" || code=$?

# No report: say why in the summary, rather than leaving it empty.
if [ ! -s "$GITHUB_STEP_SUMMARY" ]; then
  {
    printf '## seobear %s\n\n~~~~text\n' "$SEOBEAR_COMMAND"
    tail -n 50 "$output"
    printf '~~~~\n\nExit code: %s\n' "$code"
  } >> "$GITHUB_STEP_SUMMARY"
fi
exit "$code"
