#!/usr/bin/env sh
# Starts MC Region Tool on Linux and macOS.
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo
  echo "  MC Region Tool needs Node.js 18 or newer, which is free."
  echo "  Get it from https://nodejs.org or from your package manager."
  echo
  exit 1
fi

exec node server.js "$@"
