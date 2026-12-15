#!/usr/bin/env bash
# Single self-contained binary: Go netplay relay + embedded frontend -> bin/nes-web
#
#   ./scripts/build-bin.sh                        # default linux/amd64
#   GOOS=darwin GOARCH=arm64 ./scripts/build-bin.sh
set -euo pipefail
cd "$(dirname "$0")/.."

mkdir -p bin
CGO_ENABLED=0 GOOS="${GOOS:-linux}" GOARCH="${GOARCH:-amd64}" \
  go build -trimpath -ldflags='-s -w' -o bin/nes-web .

ls -lh bin/nes-web
