#!/usr/bin/env sh
DIR="$(cd "$(dirname "$0")" && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 18+ is required. https://nodejs.org/"
  exit 1
fi
exec node "$DIR/server.cjs" "$@"
