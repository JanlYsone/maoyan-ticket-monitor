#!/bin/sh
set -eu

mkdir -p dist
cp index.js config.js package.json dist/
cp run.sh dist/run.sh
chmod 755 dist/run.sh
