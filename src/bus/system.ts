import { execSync, execFileSync } from 'child_process';
import { existsSync, readFileSync, statSync, appendFileSync, writeFileSync } from 'fs';
import { join, extname } from 'path';
import { readdirSync } from 'fs';
import { ensureDir } from '../utils/atomic.js';
import { TelegramAPI } from '../telegram/api.js';
import type { BusPaths } from '../types/index.js';

// --- Types ---

export interface AutoCommitReport {
  status:
    | 'staged'
    | 'clean'
    | 'nothing_to_stage'
    | 'dry_run'
    | 'guarded_index_conflict'
    | 'inherited_index_conflict'
    | 'index_inspection_failed';
  staged: string[];
  blocked: string[];
  preexisting_staged?: string[];
  remedy?: string;
  diff_stat?: string;
}

export interface AgentGoalStatus {
  agent: string;
  org: string;
  status: 'fresh' | 'stale' | 'missing' | 'no_timestamp' | 'parse_error';
  updated?: string;
  age_days?: number;
  stale: boolean;
  reason?: string;
}

export interface GoalStalenessReport {
  summary: { total: number; stale: number; fresh: number; threshold_days: number };
  agents: AgentGoalStatus[];
}

// --- Blocked file patterns ---

const BINARY_TEMP_EXTENSIONS = new Set([
  '.log', '.tmp', '.pid', '.pyc', '.pyo', '.class', '.o', '.so', '.dylib',
]);

const EXCLUDED_DIR_PREFIXES = [
  'telegram-images/',
  'node_modules/',
  '__pycache__/',
  '.venv/',
  // Tracked source/build dirs must only reach main via a REVIEWED branch merge —
  // never an unattended daily auto-commit snapshot. (orgs/ is gitignored, so the
  // only thing auto-commit could otherwise stage is dirty work-in-progress code.)
  'src/',
  'tests/',
  'dashboard/',
  'templates/',
  'community/',
];

// Root-level tracked code/build/config files (no dir prefix) that likewise must
// only land via a reviewed merge, not a daily snapshot.
const EXCLUDED_TRACKED_FILES = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
]);

// Matches build/config files anywhere in the tree (e.g. vitest.config.ts,
// tsup.config.ts, ecosystem.config.cjs, nested tsconfig.*.json).
const TRACKED_CONFIG_RE =
  /(?:^|\/)(?:tsconfig[^/]*\.json|[^/]*\.config\.(?:ts|js|mjs|cjs|json)|ecosystem\.config\.[^/]*)$/;

const CREDENTIAL_PATTERNS = /(?:token=|key=|password=|secret=|sk-|ghp_|xoxb-|AKIA)/;

const SCRIPT_EXTENSIONS = new Set(['.sh', '.py', '.js']);

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

const EMPTY_GIT_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function autoCommitBlockReason(projectDir: string, file: string): string | null {
  if (file.endsWith('.env') || file.includes('/.env')) return 'contains_credentials';
  if (file === '.cortextos-env' || file.endsWith('/.cortextos-env')) return 'runtime_env';

  const ext = extname(file);
  if (BINARY_TEMP_EXTENSIONS.has(ext)) return 'binary_or_temp';
  if (EXCLUDED_DIR_PREFIXES.some(prefix => file.startsWith(prefix))) return 'excluded_directory';
  if (EXCLUDED_TRACKED_FILES.has(file) || TRACKED_CONFIG_RE.test(file)) {
    return 'tracked_code_review_required';
  }

  const fullPath = join(projectDir, file);
  if (existsSync(fullPath)) {
    try {
      const stat = statSync(fullPath);
      if (stat.isFile() && stat.size > MAX_FILE_SIZE) return 'over_10MB';
    } catch {
      // Keep evaluating other rules when a path cannot be statted.
    }
  }

  if (existsSync(fullPath) && !SCRIPT_EXTENSIONS.has(ext)) {
    try {
      const stat = statSync(fullPath);
      if (stat.isFile() && stat.size < MAX_FILE_SIZE) {
        const content = readFileSync(fullPath, 'utf-8');
        if (CREDENTIAL_PATTERNS.test(content)) return 'credential_pattern_detected';
      }
    } catch {
      // Binary files may throw on utf-8 read; leave them to the extension rule.
    }
  }

  return null;
}

// --- Functions ---

/**
 * Plan a self-restart. Creates a marker file and logs the reason.
 * The daemon handles the actual restart via IPC.
 * Mirrors bash bus/self-restart.sh.
 */
export function selfRestart(paths: BusPaths, agentName: string, reason?: string): void {
  const resolvedReason = reason || 'no reason specified';

  // Create restart marker
  ensureDir(paths.stateDir);
  writeFileSync(join(paths.stateDir, '.restart-planned'), resolvedReason + '\n', 'utf-8');

  // Append to restarts.log
  ensureDir(paths.logDir);
  const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const logLine = `[${timestamp}] SELF-RESTART: ${resolvedReason}\n`;
  appendFileSync(join(paths.logDir, 'restarts.log'), logLine, 'utf-8');
}

/**
 * Plan a hard restart (fresh session, no --continue).
 * Creates .force-fresh marker file; daemon checks this on next restart.
 * Mirrors bash bus/hard-restart.sh.
 */
export function hardRestart(paths: BusPaths, agentName: string, reason?: string): void {
  const resolvedReason = reason || 'no reason specified';

  // Create force-fresh marker (agent-process.ts checks this on restart)
  ensureDir(paths.stateDir);
  writeFileSync(join(paths.stateDir, '.force-fresh'), resolvedReason + '\n', 'utf-8');

  // Also create restart marker so crash-alert knows it was planned
  writeFileSync(join(paths.stateDir, '.restart-planned'), resolvedReason + '\n', 'utf-8');

  // Append to restarts.log
  ensureDir(paths.logDir);
  const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const logLine = `[${timestamp}] HARD-RESTART: ${resolvedReason}\n`;
  appendFileSync(join(paths.logDir, 'restarts.log'), logLine, 'utf-8');
}

/**
 * Auto-commit safe files in a project directory.
 * Filters out dangerous files (credentials, env, large, binary).
 * Never pushes. Mirrors bash bus/auto-commit.sh.
 */
export function autoCommit(projectDir: string, dryRun: boolean = false): AutoCommitReport {
  // Check if git repo
  try {
    execSync('git rev-parse --is-inside-work-tree', { cwd: projectDir, stdio: 'pipe', windowsHide: true });
  } catch {
    return { status: 'clean', staged: [], blocked: [] };
  }

  // Never inherit another actor's index. The caller may be a human or another
  // agent with intentional staged work; auto-commit must neither sweep it into
  // its own snapshot nor destroy that staging intent. Use the empty-tree base
  // for an unborn repository so the inspection does not depend on HEAD.
  let preexistingStaged: string[];
  try {
    let diffBase = EMPTY_GIT_TREE;
    try {
      execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
        cwd: projectDir,
        stdio: 'pipe',
        windowsHide: true,
      });
      diffBase = 'HEAD';
    } catch {
      // Unborn HEAD: compare the index to Git's canonical empty tree.
    }

    const stagedOutput = execFileSync(
      'git',
      ['diff', '--cached', '--name-only', '-z', diffBase, '--'],
      { cwd: projectDir, encoding: 'utf-8', windowsHide: true },
    );
    preexistingStaged = stagedOutput.split('\0').filter(Boolean);
  } catch {
    return {
      status: 'index_inspection_failed',
      staged: [],
      blocked: [],
      remedy: 'Auto-commit could not inspect the Git index. Run `git status` to inspect the failure, resolve it, then retry; no files were staged.',
    };
  }

  if (preexistingStaged.length > 0) {
    const guarded = preexistingStaged
      .map(file => ({ file, reason: autoCommitBlockReason(projectDir, file) }))
      .filter((entry): entry is { file: string; reason: string } => entry.reason !== null)
      .map(entry => `${entry.file}:${entry.reason}`);

    return {
      status: guarded.length > 0 ? 'guarded_index_conflict' : 'inherited_index_conflict',
      staged: [],
      blocked: guarded,
      preexisting_staged: preexistingStaged,
      remedy: guarded.length > 0
        ? 'A policy-guarded path is already staged. Review that deliberate staging decision; run `git commit` through the reviewed merge process, or run `git restore --staged -- .` before retrying auto-commit.'
        : 'The Git index already contains staged work. Run `git commit` or `git restore --staged -- .` before retrying auto-commit.',
    };
  }

  // Get changed files
  let porcelainOutput: string;
  try {
    porcelainOutput = execSync('git status --porcelain', { cwd: projectDir, encoding: 'utf-8', windowsHide: true });
  } catch {
    return {
      status: 'index_inspection_failed',
      staged: [],
      blocked: [],
      remedy: 'Auto-commit could not inspect the Git index. Run `git status` to inspect the failure, resolve it, then retry; no files were staged.',
    };
  }

  if (!porcelainOutput.trim()) {
    return { status: 'clean', staged: [], blocked: [] };
  }

  const changedFiles = porcelainOutput
    .split('\n')
    .filter(line => line.trim())
    .map(line => line.slice(3)); // cut from column 4 (0-indexed col 3)

  const staged: string[] = [];
  const blocked: string[] = [];

  for (const file of changedFiles) {
    if (!file) continue;

    const blockReason = autoCommitBlockReason(projectDir, file);
    if (blockReason !== null) {
      blocked.push(`${file}:${blockReason}`);
      continue;
    }

    staged.push(file);
  }

  if (staged.length === 0) {
    return { status: 'nothing_to_stage', staged: [], blocked };
  }

  if (dryRun) {
    return { status: 'dry_run', staged, blocked };
  }

  // Stage safe files
  for (const file of staged) {
    try {
      execFileSync('git', ['add', file], { cwd: projectDir, stdio: 'pipe', windowsHide: true });
    } catch {
      // Ignore individual add failures
    }
  }

  // Get diff stat
  let diffStat: string | undefined;
  try {
    const stat = execSync('git diff --cached --stat', { cwd: projectDir, encoding: 'utf-8', windowsHide: true });
    const lines = stat.trim().split('\n');
    diffStat = lines[lines.length - 1]?.trim() || undefined;
  } catch {
    // Ignore
  }

  return { status: 'staged', staged, blocked, diff_stat: diffStat };
}

/**
 * Check goal staleness for all agents across all orgs.
 * Mirrors bash bus/check-goal-staleness.sh.
 */
export function checkGoalStaleness(
  projectRoot: string,
  thresholdDays: number = 7,
): GoalStalenessReport {
  const agents: AgentGoalStatus[] = [];
  const thresholdMs = thresholdDays * 86400 * 1000;
  const now = Date.now();

  const orgsDir = join(projectRoot, 'orgs');
  if (!existsSync(orgsDir)) {
    return {
      summary: { total: 0, stale: 0, fresh: 0, threshold_days: thresholdDays },
      agents: [],
    };
  }

  let orgNames: string[];
  try {
    orgNames = readdirSync(orgsDir).filter(name => {
      try {
        return statSync(join(orgsDir, name)).isDirectory();
      } catch {
        return false;
      }
    });
  } catch {
    orgNames = [];
  }

  for (const orgName of orgNames) {
    const agentsDir = join(orgsDir, orgName, 'agents');
    if (!existsSync(agentsDir)) continue;

    let agentNames: string[];
    try {
      agentNames = readdirSync(agentsDir).filter(name => {
        // Validate agent name (lowercase, numbers, hyphens, underscores)
        if (!/^[a-z0-9_-]+$/.test(name)) return false;
        try {
          return statSync(join(agentsDir, name)).isDirectory();
        } catch {
          return false;
        }
      });
    } catch {
      continue;
    }

    for (const agentName of agentNames) {
      const goalsFile = join(agentsDir, agentName, 'GOALS.md');

      if (!existsSync(goalsFile)) {
        agents.push({
          agent: agentName,
          org: orgName,
          status: 'missing',
          stale: true,
          reason: 'no GOALS.md file',
        });
        continue;
      }

      // Read and parse GOALS.md
      let content: string;
      try {
        content = readFileSync(goalsFile, 'utf-8');
      } catch {
        agents.push({
          agent: agentName,
          org: orgName,
          status: 'missing',
          stale: true,
          reason: 'could not read GOALS.md',
        });
        continue;
      }

      // Find "## Updated" section and get the next line
      const lines = content.split('\n');
      let updatedLine: string | null = null;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim().startsWith('## Updated')) {
          // Get next non-empty line
          for (let j = i + 1; j < lines.length; j++) {
            const trimmed = lines[j].trim();
            if (trimmed && !trimmed.startsWith('##')) {
              updatedLine = trimmed;
              break;
            }
          }
          break;
        }
      }

      if (!updatedLine) {
        agents.push({
          agent: agentName,
          org: orgName,
          status: 'no_timestamp',
          stale: true,
          reason: 'no Updated timestamp in GOALS.md',
        });
        continue;
      }

      // Parse ISO 8601 timestamp
      const parsedDate = new Date(updatedLine);
      if (isNaN(parsedDate.getTime())) {
        agents.push({
          agent: agentName,
          org: orgName,
          status: 'parse_error',
          updated: updatedLine,
          stale: true,
          reason: 'could not parse timestamp',
        });
        continue;
      }

      const ageMs = now - parsedDate.getTime();
      const ageDays = Math.floor(ageMs / 86400000);
      const isStale = ageMs > thresholdMs;

      agents.push({
        agent: agentName,
        org: orgName,
        status: isStale ? 'stale' : 'fresh',
        updated: updatedLine,
        age_days: ageDays,
        stale: isStale,
        reason: isStale
          ? `${ageDays} days since last update (threshold: ${thresholdDays})`
          : undefined,
      });
    }
  }

  const total = agents.length;
  const staleCount = agents.filter(a => a.stale).length;
  const freshCount = agents.filter(a => !a.stale).length;

  return {
    summary: {
      total,
      stale: staleCount,
      fresh: freshCount,
      threshold_days: thresholdDays,
    },
    agents,
  };
}

/**
 * Post a message to the org's Telegram activity channel.
 *
 * Returns false if not configured (silent fail — callers can ignore the
 * return value and treat activity-channel posting as best-effort).
 *
 * `replyMarkup` is an optional Telegram inline keyboard (or any reply
 * markup shape). When provided, the message ships with the keyboard
 * attached — used for interactive workflows like approval Approve/Deny
 * buttons posted alongside approval creation. Leaving it undefined
 * preserves the prior one-way notification shape exactly.
 *
 * Mirrors bash bus/post-activity.sh.
 */
export async function postActivity(
  orgDir: string,
  ctxRoot: string,
  org: string,
  message: string,
  replyMarkup?: object,
  timeoutMs?: number,
): Promise<boolean> {
  // Look for activity-channel.env
  const candidates = [
    join(orgDir, 'activity-channel.env'),
    join(ctxRoot, 'orgs', org, 'activity-channel.env'),
  ];

  let configPath: string | null = null;
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      configPath = candidate;
      break;
    }
  }

  if (!configPath) {
    return false;
  }

  // Parse the env file
  let botToken: string | undefined;
  let chatId: string | undefined;

  try {
    const content = readFileSync(configPath, 'utf-8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const value = trimmed.slice(eqIdx + 1).trim();
      if (key === 'ACTIVITY_BOT_TOKEN') botToken = value;
      if (key === 'ACTIVITY_CHAT_ID') chatId = value;
    }
  } catch {
    return false;
  }

  if (!botToken || !chatId) {
    return false;
  }

  try {
    const api = new TelegramAPI(botToken);
    await api.sendMessage(chatId, message, replyMarkup, timeoutMs ? { timeoutMs } : undefined);
    return true;
  } catch {
    return false;
  }
}
