# Non-Skill Heredoc Guidance Hardening Review Packet

Task: `task_1787088740079_06715740`

Predecessor: `task_1785759032065_67335399`, commit `4d5e9f5`

## Scope

Aurex ruled the 19 destructive heredocs in 14 non-skill onboarding/CLAUDE guidance files as real exposure but outside the predecessor skill-only patch. This follow-up changes exactly that recorded population and no live agent state.

| Surface | Files | Overwrite blocks | Targets |
|---|---:|---:|---|
| `.claude/commands/onboarding.md` | 1 | 2 | orchestrator `.env`, `dashboard.env` |
| Template `ONBOARDING.md` | 4 | 6 | `current.md`, `MEMORY.md`, `goals.json`, analyst `.env` |
| Template `CLAUDE.md` | 2 | 2 | agent `.env`, `goals.json` |
| Community `ONBOARDING.md` | 5 | 7 | `current.md`, `MEMORY.md`, `goals.json`, analyst `.env` |
| Community `CLAUDE.md` | 2 | 2 | agent `.env`, `goals.json` |
| **Total** | **14** | **19** | |

Changed files:

- `.claude/commands/onboarding.md`
- `templates/agent/ONBOARDING.md`
- `templates/agent-codex/ONBOARDING.md`
- `templates/analyst/{CLAUDE.md,ONBOARDING.md}`
- `templates/orchestrator/{CLAUDE.md,ONBOARDING.md}`
- `community/agents/agent/ONBOARDING.md`
- `community/agents/analyst/{CLAUDE.md,ONBOARDING.md}`
- `community/agents/orchestrator/{CLAUDE.md,ONBOARDING.md}`
- `community/agents/research-agent/ONBOARDING.md`
- `community/agents/security/ONBOARDING.md`

## Transformation

Before:

```bash
cat > "$TARGET" << 'EOF'
<content>
EOF
<unrelated follow-up>
```

After:

```bash
WRITE_TARGET="$TARGET"
if ! CAT_BIN=$(command -v cat); then
  echo "ERROR: cat is unavailable; refusing to overwrite $WRITE_TARGET." >&2
  exit 1
fi
if ! "$CAT_BIN" > "$WRITE_TARGET" << 'EOF'
<content>
EOF
then
  echo "ERROR: failed to write $WRITE_TARGET." >&2
  exit 1
fi
<follow-up runs only after the write succeeded>
```

Every target expression, quoted/unquoted delimiter, heredoc body, and downstream command was preserved. Previously unquoted target expressions are now quoted through `WRITE_TARGET`.

## Verification

- Fresh pre-edit inventory: 154 candidate non-skill files, 19 occurrences, 14 files.
- All 14 files were clean before editing.
- Rewrite assertion: exactly 19 occurrences in exactly 14 files.
- Diff: 190 insertions, 19 deletions before adding this report.
- Structural post-check: 0 direct unsafe heredocs; 19 target bindings; 19 resolution guards; 19 guarded heredocs; 19 same-operation failure branches.
- Git Bash syntax: 19/19 exact rewritten snippets pass `bash -n` after removing only common Markdown indentation.
- Independent all-heredoc scan: 19 overwrite lines, 0 alternate/unguarded forms.
- `git diff --check`: clean.
- Behavioral stripped-PATH and normal-PATH controls are inherited unchanged from the identical reviewed pattern in predecessor report `heredoc-write-hardening-2026-08-18.md`.

## Non-actions

No onboarding command was executed. No `.env`, `dashboard.env`, `MEMORY.md`, `goals.json`, experiment surface, build, deploy, live cascade, or agent lifecycle state was mutated by the verification workflow.
