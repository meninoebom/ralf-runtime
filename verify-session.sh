#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
latest="${1:-$(ls -t recordings/*.jsonl | head -1)}"
echo "Checking $latest"
exec bun src/recording/verify.ts "$latest"
