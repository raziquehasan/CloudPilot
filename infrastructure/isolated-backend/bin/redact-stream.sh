#!/bin/sh
# CloudPilot live-config redaction filter.
#
# Reads stdin, writes stdout with credential-shaped content
# replaced by ***REDACTED***. This is a SAFEGUARD, not a
# guarantee: the operator must still review the bundle
# before sharing. Usage: redact-stream.sh < input > output
set -eu

sed -E \
    -e 's/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*$/***REDACTED PRIVATE KEY BLOCK***/' \
    -e 's/-----END [A-Z0-9 ]*PRIVATE KEY-----.*$/***REDACTED PRIVATE KEY BLOCK***/' \
    -e 's/\b(AKIA|ASIA)[0-9A-Z]{16}\b/***REDACTED AWS KEY***/g' \
    -e 's#(://[^/:@[:space:]]+:)[^@[:space:]]+@#\1***REDACTED***@#g' \
    -e 's/\b([Pp]assword|[Pp]asswd|[Ss]ecret|[Tt]oken|[Aa]pi[_-]?[Kk]ey|[Aa]uthorization|[Cc]redential|[Bb]earer)(["'"'"']?[[:space:]]*[:=][[:space:]]*)"[^"]*"/\1\2"***REDACTED***"/g' \
    -e "s/\\b([Pp]assword|[Pp]asswd|[Ss]ecret|[Tt]oken|[Aa]pi[_-]?[Kk]ey|[Aa]uthorization|[Cc]redential|[Bb]earer)([\"']?[[:space:]]*[:=][[:space:]]*)'[^']*'/\\1\\2'***REDACTED***'/g" \
    -e 's/\b([Pp]assword|[Pp]asswd|[Ss]ecret|[Tt]oken|[Aa]pi[_-]?[Kk]ey|[Aa]uthorization|[Cc]redential|[Bb]earer)(["'"'"']?[[:space:]]*[:=][[:space:]]*)[^[:space:]"'"'"',}]+/\1\2***REDACTED***/g' \
    -e 's/\b([A-Z][A-Z0-9_]*(PASSWORD|SECRET|TOKEN|KEY|CREDENTIAL)[A-Z0-9_]*)=([^[:space:]]+)/\1=***REDACTED***/g'
