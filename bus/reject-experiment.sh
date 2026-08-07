#!/usr/bin/env bash
# reject-experiment.sh — Terminally reject a proposed experiment
# Usage: reject-experiment.sh <experiment-id> <approval-id> [--agent <name>]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CLI="${SCRIPT_DIR}/../dist/cli.js"

EXPERIMENT_ID="${1:-}"
APPROVAL_ID="${2:-}"
if [[ -z "$EXPERIMENT_ID" || -z "$APPROVAL_ID" ]]; then
  echo "Usage: reject-experiment.sh <experiment-id> <approval-id> [--agent <name>]" >&2
  exit 1
fi

shift 2
exec node "$CLI" bus reject-experiment "$EXPERIMENT_ID" --approval-id "$APPROVAL_ID" "$@"
