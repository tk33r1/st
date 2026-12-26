#!/usr/bin/env bash
set -e
mkdir -p _site && cp -r heart-view.html index.html images assets favicon.ico data _site/
git rev-parse HEAD > _site/rev.txt
