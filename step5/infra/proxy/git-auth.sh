#!/bin/bash
# Squid のヘルパー（squid.conf の git_token）。1 行ごとに、今の git のトークンを返す。トークンがなければ ERR
while read -r _; do
  if auth=$(< /run/gekko-squid-git/auth) 2>/dev/null && [ -n "$auth" ]; then echo "OK auth=$auth"; else echo ERR; fi
done
