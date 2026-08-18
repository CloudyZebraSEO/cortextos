# Heredoc File-Write Hardening Review Packet

Task: `task_1785759032065_67335399`

## Finding

In Git Bash with `PATH=/definitely/missing`, the shell opens an overwrite redirect before resolving `cat`. A synthetic 27-byte file became 0 bytes, `cat` returned 127, a later builtin still printed a success-looking message, and the overall script exited 0. The equivalent append attempt returned 127 without changing the existing file's 24 bytes or mtime.

The validated replacement resolves `cat` before the shell can open the target and makes the heredoc command's own exit status authoritative. Under stripped PATH it exits 1 without changing the target's bytes or mtime; under normal PATH it writes the expected content and exits 0.

## In-scope inventory and changes

Explicit recursive enumeration scanned 209 `SKILL.md` files plus five non-`SKILL.md` support files under skill directories.

| Skill family | Files | Overwrite blocks | Material targets |
|---|---:|---:|---|
| agent-management | 7 | 14 | agent `.env` |
| agent-migration | 1 | 2 | new-agent `.env`, `goals.json` |
| autoresearch | 6 | 6 | experiment `current.md` |
| goal-management | 2 | 4 | agent/orchestrator `goals.json` |
| m2c1-worker | 8 | 16 | `.claude/settings.json`, worker `.env` |
| morning-review | 2 | 2 | agent `goals.json` |
| **Total** | **26** | **44** | |

Every material block was changed. No support-script block required a change. Append-only memory heredocs were classified separately because unresolved `cat` does not truncate their existing targets.

Changed files:

- `templates/agent/.claude/skills/{agent-management,autoresearch,m2c1-worker}/SKILL.md`
- `templates/agent-codex/plugins/cortextos-agent-skills/skills/{agent-management,autoresearch,m2c1-worker}/SKILL.md`
- `templates/analyst/.claude/skills/{agent-management,m2c1-worker}/SKILL.md`
- `templates/m2c1-worker/.claude/skills/m2c1-worker/SKILL.md`
- `templates/orchestrator/.claude/skills/{agent-management,agent-migration,autoresearch,goal-management,m2c1-worker,morning-review}/SKILL.md`
- `community/agents/research-agent/.claude/skills/{agent-management,autoresearch,m2c1-worker}/SKILL.md`
- `community/agents/security/.claude/skills/{agent-management,autoresearch,m2c1-worker}/SKILL.md`
- `community/skills/{agent-management,autoresearch,goal-management,m2c1-worker,morning-review}/SKILL.md`

## Before and after

Before:

```bash
cat > "$TARGET" << 'EOF'
<content>
EOF
<unrelated follow-up command that may succeed>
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
<follow-up command runs only after the write itself succeeded>
```

The target expression and original quoted/unquoted delimiter were preserved in every block. Unquoted target expressions were converted to a quoted `WRITE_TARGET` assignment.

## Verification

- Rewrite assertion: exactly 44 occurrences in exactly 26 files.
- Structural post-check: 0 direct `cat > ... <<` blocks remain.
- Symmetric controls: 44 target bindings, 44 resolution guards, 44 guarded heredocs, 44 write-failure branches.
- Git Bash syntax check: 44/44 rewritten snippets pass `bash -n` after removing only common Markdown list indentation.
- Independent all-heredoc scan: 44 overwrite-heredoc lines, 0 unguarded or alternate overwrite forms.
- Behavioral controls: stripped PATH preserves bytes/mtime and exits 1; normal PATH writes expected bytes and exits 0.

## Recorded out-of-scope exposure

Fourteen non-skill guidance files contain 19 equivalent destructive heredocs: `.claude/commands/onboarding.md` plus template/community `ONBOARDING.md` and `CLAUDE.md` files. Targets include `.env`, `dashboard.env`, `MEMORY.md`, `goals.json`, and experiment `current.md`. They were inventoried but not modified because this task's ruled edit surface was skills and skill support scripts. They should receive a separate scope decision rather than being silently treated as covered by this patch.
