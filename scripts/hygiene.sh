#!/usr/bin/env bash
# What must never be in the repository: secrets, planning and environment files, any Markdown
# but README.md, and the owner's personal e-mail addresses. One set of rules for both callers:
#   scripts/hygiene.sh staged    what the next commit adds (.githooks/pre-commit)
#   scripts/hygiene.sh tracked   every tracked file (CI)
# A finding names the file, never the value: CI logs are public.
set -euo pipefail
mode="${1:-}"
# The names, each ended by a NUL: git prints one with a letter outside ASCII quoted and escaped otherwise.
case "$mode" in
  staged) names() { git diff --cached --name-only --diff-filter=ACMR -z; } ;;
  tracked) names() { git ls-files -z; } ;;
  *) echo "usage: scripts/hygiene.sh staged|tracked" >&2; exit 2 ;;
esac
fail=0
refuse() { echo "hygiene: $1" >&2; fail=1; }

while IFS= read -r -d '' f; do
  case "$f" in
    CLAUDE.md|CLAUDE.local.md|AGENTS.md|.claude/*|_bmad/*|_bmad-output/*|*.docx) refuse "'$f' must not be committed." ;;
    .env.example) ;;
    .env|.env.*) refuse "environment file '$f' must not be committed." ;;
    README.md) ;;
    *.md) refuse "README.md is the only Markdown file allowed: '$f'." ;;
  esac
done < <(names)

# The lines to look at, each as "<file>:<text>".
lines() {
  if [ "$mode" = tracked ]; then
    git -c core.quotePath=false grep -I --cached -e '' -- .
  else
    git -c core.quotePath=false diff --cached -U0 --no-color --no-ext-diff --src-prefix=a/ --dst-prefix=b/ \
      | awk '/^diff --git /{ hunk = 0; next } /^@@ /{ hunk = 1; next } !hunk && /^\+\+\+ /{ f = substr($0, 7) } hunk && /^\+/{ print f ":" substr($0, 2) }'
  fi
}
found() { cut -d: -f1 | sort -u | tr '\n' ' ' | sed 's/ $//'; }

# Stellar secret seeds, private keys and common API tokens; then any value beside a name that says
# it is a secret, quoted as in code or bare as in an environment file. A quoted 56-character C... or
# G... value is a public Stellar address, whatever the field is called, and is taken out first.
seeds_and_tokens='S[A-Z2-7]{55}|-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----|sk_(live|test)_[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{36}'
name='(api[_-]?key|secret|token|password)'
quoted_secret="$name[\"']?[[:space:]]*[:=][[:space:]]*[\"'][A-Za-z0-9_-]{16,}"
bare_secret="^[^:]*:[[:space:]]*(export +)?[A-Z0-9_]*$name=[A-Za-z0-9_-]{16,}"
no_addresses() { LC_ALL=C sed -E "s/[\"'][CG][A-Z2-7]{55}[\"']//g"; }
hits="$({ lines | grep -E "$seeds_and_tokens" || true; lines | no_addresses | grep -Ei "$quoted_secret|$bare_secret" || true; } | found)"
[ -z "$hits" ] || refuse "possible secret in: $hits"

# Personal e-mail addresses. Only SHA-256 hashes of the lowercased addresses are stored here,
# so this file does not leak them.
blocked_email_hashes="4488f5bceb88c46aa16a24f05c64013431d2ef44a43b9a76fa17176647af942f 77872b0de5d70924e73b2a9deaad7586c1114d300e3f9c0d87156a9b2ab2ba4f"
while IFS= read -r addr; do
  [ -z "$addr" ] && continue
  h="$(printf %s "$addr" | tr '[:upper:]' '[:lower:]' | shasum -a 256 | cut -c1-64)"
  case " $blocked_email_hashes " in
    *" $h "*) refuse "a personal e-mail address." ;;
  esac
done < <(lines | grep -oE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' | sort -u || true)

exit "$fail"
