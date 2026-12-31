#!/bin/bash
set +e; export GALAMOTH_RULES_DIR="$(pwd)/rules"; B="$(pwd)/bin/galamoth"
cd /tmp && rm -rf demo && mkdir demo && cd demo && git init -q && git config user.email t@t && git config user.name t
echo "pwd=\"root123\"" > Config.java; echo '<dependency><artifactId>log4j-core</artifactId><version>2.14.1</version></dependency>' > pom.xml
git add -A && git commit -qm x
node "$B" doctor --root /tmp/demo >/dev/null 2>&1; echo "doctor exit=$?"
node "$B" scan --root /tmp/demo --json > /tmp/galamoth-smoke-r.json 2>/dev/null; echo "scan exit=$?"; grep -o '"verdict":"[A-Z_]*"' r.json; grep -c LEAK /tmp/galamoth-smoke-r.json; grep -q root123 /tmp/galamoth-smoke-r.json && echo LEAK明文 || echo 无明文 ✅
node "$B" fix --root /tmp/demo >/dev/null 2>&1; echo "fix exit=$? (期望3)"
