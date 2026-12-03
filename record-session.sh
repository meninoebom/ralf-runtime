#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
export RALF_SCENE="${1:-house-session}"
export RALF_RECORD_FILE="recordings/session-$(date +%Y%m%d-%H%M%S).jsonl"
echo "Recording scene \"$RALF_SCENE\" to runtime/$RALF_RECORD_FILE"
echo "Open http://localhost:3100 (camera) and http://localhost:3200 (sound, click once). Ctrl+C to stop."
exec ../scripts/dev.sh
