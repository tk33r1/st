#!/usr/bin/env bash
set -e
mkdir -p _site && cp -r ds-app ds-*.html index.html images assets favicon.ico design _site/ && node .github/scripts/check-design-system.mjs --css > _site/design/system.css
git rev-parse HEAD > _site/ds-rev.txt
