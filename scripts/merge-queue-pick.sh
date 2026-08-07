#!/usr/bin/env bash
# merge-queue-pick.sh — cherry-pick a merge-queue batch, classifying each commit by
# WORKING-TREE STATE rather than by cherry-pick's exit code.
#
# ---------------------------------------------------------------------------
# THE DEFECT THIS FIXES (atlas, 2026-08-05)
# ---------------------------------------------------------------------------
# `git cherry-pick` exits non-zero for TWO OPPOSITE situations:
#
#   (a) a real semantic conflict          -> unmerged paths exist
#   (b) the change is already in HEAD     -> NO unmerged paths; git refuses an
#       ("...previous cherry-pick is now empty")   empty commit
#
# A loop that branches on `$?` collapses both into "CONFLICT". In the 2026-08-05
# batch that mislabelled 9afd0e3. Nothing was wrongly excluded that day, but only
# by luck: both labels happened to share a disposition. An EMPTY misfiled as
# CONFLICT on a commit whose content is NOT in HEAD gets dropped as too-hard
# while being trivially landable — silently, with no error.
#
# FIX: branch on `git diff --name-only --diff-filter=U` being non-empty. That is
# the state that actually distinguishes (a) from (b). Exit code cannot.
#
# ---------------------------------------------------------------------------
# SAFETY (learned the hard way — see the 2026-08-05 near-miss)
# ---------------------------------------------------------------------------
# This script NEVER runs `reset --hard`, `stash`, `checkout --`, or `clean`.
# An earlier audit script carried `git reset --hard HEAD` as dry-run cleanup and
# would have destroyed two only-copy tracked files. It was caught by re-reading
# the script, not by any check. So:
#   * refuses to run in the PRIMARY worktree — picks happen in a dedicated one
#   * refuses to start unless the tree is clean
#   * recovery uses `cherry-pick --abort/--skip`, which are sequencer-scoped and
#     cannot touch unrelated modified files
#
# Usage:
#   scripts/merge-queue-pick.sh --classify <sha>...   # read-only, no mutation
#   scripts/merge-queue-pick.sh --pick     <sha>...   # pick, STATE-classified
#   scripts/merge-queue-pick.sh --self-test           # prove the discriminator
set -uo pipefail

GIT="${GIT:-git}"

die() { printf 'ERROR: %s\n' "$*" >&2; exit 2; }

# --- unmerged paths: THE discriminator -------------------------------------
unmerged_paths() { "$GIT" diff --name-only --diff-filter=U 2>/dev/null; }
has_unmerged()   { [ -n "$(unmerged_paths)" ]; }

# --- read-only classification ----------------------------------------------
# Never mutates: uses apply --check, which is a dry run.
classify_readonly() {
  local sha="$1" patch fwd=1 rev=1 inhead
  if "$GIT" merge-base --is-ancestor "$sha" HEAD 2>/dev/null; then
    inhead=ancestor
  else
    # `git cherry HEAD <sha>` reports on the WHOLE RANGE HEAD..<sha>, one line
    # per commit. Grepping it for '^-' therefore answers "is ANY commit in that
    # range patch-equivalent", not "is THIS one". That misread 035e740 as
    # patch-equiv off a '-' line belonging to its ancestor 31e1a5b, while the
    # real verdict for 035e740 was '+' (absent). Pass <sha>^ as the limit so
    # exactly one commit is considered, and match that commit's own line.
    local full line
    full=$("$GIT" rev-parse "$sha" 2>/dev/null)
    line=$("$GIT" --no-pager cherry HEAD "$sha" "${sha}^" 2>/dev/null | grep -F "$full")
    case "$line" in
      -*) inhead=patch-equiv ;;
      +*) inhead=absent ;;
      *)  inhead=unknown ;;
    esac
  fi
  patch=$("$GIT" --no-pager format-patch -1 --stdout "$sha" 2>/dev/null)
  printf '%s' "$patch" | "$GIT" apply --check - >/dev/null 2>&1 && fwd=0
  printf '%s' "$patch" | "$GIT" apply --reverse --check - >/dev/null 2>&1 && rev=0
  if   [ $rev -eq 0 ]; then printf '%s\tREDUNDANT\t%s\n' "$sha" "$inhead"
  elif [ $fwd -eq 0 ]; then printf '%s\tAPPLIES\t%s\n'   "$sha" "$inhead"
  else                      printf '%s\tCONFLICT\t%s\n'  "$sha" "$inhead"
  fi
}

# --- the pick loop ---------------------------------------------------------
# Returns a disposition per commit decided by STATE, never by exit code.
pick_one() {
  local sha="$1" rc=0
  "$GIT" cherry-pick "$sha" >/dev/null 2>&1 || rc=$?

  if [ "$rc" -eq 0 ]; then
    printf '%s\tLANDED\tclean pick\n' "$sha"; return 0
  fi

  # rc != 0. Do NOT branch here — rc alone cannot tell these apart.
  if has_unmerged; then
    local files; files=$(unmerged_paths | tr '\n' ' ')
    printf '%s\tCONFLICT\tunmerged: %s\n' "$sha" "${files% }"
    "$GIT" cherry-pick --abort >/dev/null 2>&1 \
      || die "cherry-pick --abort failed on $sha; tree left mid-pick, STOPPING"
    return 1
  fi

  # Non-zero with NO unmerged paths => nothing to apply; content already present.
  # This is the case the old exit-code loop reported as CONFLICT.
  printf '%s\tREDUNDANT\tno unmerged paths; change already in HEAD\n' "$sha"
  "$GIT" cherry-pick --skip >/dev/null 2>&1 \
    || "$GIT" cherry-pick --quit >/dev/null 2>&1 \
    || die "could not clear sequencer after redundant pick $sha, STOPPING"
  return 0
}

require_safe_tree() {
  local common primary
  common=$("$GIT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)
  primary=$(dirname "$common")
  [ "$(cd "$(pwd)" && pwd -P)" != "$(cd "$primary" && pwd -P)" ] \
    || die "refusing to run in the PRIMARY worktree ($primary). Use 'git worktree add' — the primary tree holds modified only-copy files."
  [ -z "$("$GIT" status --porcelain)" ] \
    || die "working tree not clean; refusing to pick (this script never stashes or resets)"
}

# --- self-test: prove the discriminator fires on BOTH cases ----------------
# A classifier that has only ever seen one outcome is not known to discriminate.
self_test() {
  local tmp rc=0
  tmp=$(mktemp -d) || die "mktemp failed"
  (
    set -e
    cd "$tmp"
    "$GIT" init -q .; "$GIT" config user.email t@t; "$GIT" config user.name t
    echo base > f.txt; "$GIT" add f.txt; "$GIT" commit -qm base
    "$GIT" checkout -q -b side
    echo side > f.txt; "$GIT" commit -qam side-change      # SIDE
    "$GIT" checkout -q main 2>/dev/null || "$GIT" checkout -q master
    echo main > f.txt; "$GIT" commit -qam main-change      # conflicting
    "$GIT" checkout -q -b redundant-base side
    "$GIT" checkout -q -                                    # back
  ) || { rm -rf "$tmp"; die "self-test fixture setup failed"; }

  # Each case reports "<exit-code> <label>" so the run carries BOTH the old
  # signal and the new one, and the negative control is visible rather than
  # asserted in a comment.

  # CASE 1 — real conflict: must report CONFLICT with unmerged paths.
  local out1
  out1=$(cd "$tmp" && GIT="$GIT" bash -c '
    unmerged(){ git diff --name-only --diff-filter=U; }
    rc=0; git cherry-pick side >/dev/null 2>&1 || rc=$?
    if [ -n "$(unmerged)" ]; then echo "$rc CONFLICT"; else echo "$rc REDUNDANT"; fi
    git cherry-pick --abort >/dev/null 2>&1 || true')

  # CASE 2 — already applied: non-zero exit, NO unmerged paths => REDUNDANT.
  local out2
  out2=$(cd "$tmp" && GIT="$GIT" bash -c '
    unmerged(){ git diff --name-only --diff-filter=U; }
    git checkout -q -B probe side
    rc=0; git cherry-pick side >/dev/null 2>&1 || rc=$?
    if [ -n "$(unmerged)" ]; then echo "$rc CONFLICT"; else echo "$rc REDUNDANT"; fi
    git cherry-pick --quit >/dev/null 2>&1 || true')

  rm -rf "$tmp"
  local rc1="${out1%% *}" lab1="${out1##* }"
  local rc2="${out2%% *}" lab2="${out2##* }"
  printf 'self-test  real-conflict   -> exit=%s state=%s (expect CONFLICT)\n'  "$rc1" "$lab1"
  printf 'self-test  already-applied -> exit=%s state=%s (expect REDUNDANT)\n' "$rc2" "$lab2"

  # NEGATIVE CONTROL: the old instrument must be shown INCAPABLE, not assumed so.
  # If the two exit codes ever differ, exit-code branching would have worked and
  # this whole fix rests on a false premise — so fail loudly rather than pass.
  if [ "$rc1" = "$rc2" ] && [ "$rc1" != 0 ]; then
    printf 'negative control: BOTH cases exit %s — exit code cannot separate them.\n' "$rc1"
  else
    printf 'SELF-TEST FAIL: exit codes differ (%s vs %s); the stated premise is wrong.\n' "$rc1" "$rc2"
    return 1
  fi

  if [ "$lab1" = CONFLICT ] && [ "$lab2" = REDUNDANT ]; then
    echo 'SELF-TEST PASS: identical exit codes, DIFFERENT states, correctly separated.'
  else
    echo 'SELF-TEST FAIL: discriminator did not separate the two cases.'; rc=1
  fi
  return $rc
}

# --- main ------------------------------------------------------------------
[ $# -ge 1 ] || die "usage: $0 --classify|--pick <sha>... | --self-test"
mode="$1"; shift
case "$mode" in
  --self-test) self_test ;;
  --classify)
    [ $# -ge 1 ] || die "--classify needs at least one sha"
    printf 'COMMIT\tSTATE\tIN-HEAD\n'
    for s in "$@"; do classify_readonly "$s"; done ;;
  --pick)
    [ $# -ge 1 ] || die "--pick needs at least one sha"
    require_safe_tree
    printf 'COMMIT\tDISPOSITION\tDETAIL\n'
    for s in "$@"; do pick_one "$s" || true; done ;;
  *) die "unknown mode: $mode" ;;
esac
