#!/usr/bin/env bash
# The checks a CI run must pass. Identical steps to what .github/workflows/ci.yml
# would run; kept here so they can be run locally and by any runner.
set -euo pipefail
npm ci
npx tsc --noEmit
npx vitest run
