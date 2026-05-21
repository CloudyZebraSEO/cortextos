import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import type { BusPaths } from '../types/index.js';
import { normalizeOrgName } from '../utils/org.js';

/**
 * Knowledge base integration — calls mmrag.py directly (cross-platform,
 * no bash dependency).  Previously wrapped kb-*.sh bash scripts.
 */

/**
 * Resolve the Python interpreter inside the knowledge-base venv,
 * accounting for Windows vs Unix layout.
 */
function getVenvPython(frameworkRoot: string): string {
  const isWin = process.platform === 'win32';
  const venvBin = isWin ? 'Scripts' : 'bin';
  const pythonExe = isWin ? 'python.exe' : 'python3';
  return join(frameworkRoot, 'knowledge-base', 'venv', venvBin, pythonExe);
}

/**
 * Load .env and secrets.env files the same way the bash scripts did
 * (`set -o allexport && source …`).  Returns a flat key→value map.
 */
function loadSecretsEnv(frameworkRoot: string, org: string): Record<string, string> {
  const secretsPath = join(frameworkRoot, 'orgs', org, 'secrets.env');
  const dotenvPath = join(frameworkRoot, '.env');
  const vars: Record<string, string> = {};
  for (const p of [dotenvPath, secretsPath]) {
    if (existsSync(p)) {
      for (const line of readFileSync(p, 'utf-8').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const idx = trimmed.indexOf('=');
        if (idx > 0) {
          let val = trimmed.slice(idx + 1);
          // Strip surrounding quotes (single or double) that some .env files use
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          vars[trimmed.slice(0, idx)] = val;
        }
      }
    }
  }
  return vars;
}

/**
 * Check whether the knowledge base config file exists for a given env.
 *
 * The Python MMRAG tool loads its config from env.MMRAG_CONFIG
 * (`knowledge-base/config.json` under the org's state dir) and exits with
 * "Config not found. Run setup first" if the file is absent. When that
 * happens, execFileSync throws a non-zero-exit error which — if not caught
 * — produces a user-facing unhandled-throw stack dump on top of the
 * already-printed Python error. This helper lets callers detect the
 * missing-config state UP FRONT and respond gracefully (warn + return)
 * instead of relying on brittle stderr string matching after the throw.
 */
function kbConfigured(env: Record<string, string>): boolean {
  return existsSync(env.MMRAG_CONFIG);
}

/**
 * Build the full env object needed by mmrag.py calls.
 */
function buildKBEnv(
  frameworkRoot: string,
  org: string,
  instanceId: string,
  agent?: string,
): Record<string, string> {
  // Normalize org to its canonical filesystem casing BEFORE touching any
  // paths. Without this, a lowercase --org arg produces a ghost state dir
  // (~/.cortextos/<instance>/orgs/<lowercase>/knowledge-base/) with its own
  // MMRAG config.json, splitting KB state across two directories and
  // polluting dashboard sync with hits against a non-existent org.
  const canonicalOrg = normalizeOrgName(frameworkRoot, org);
  const kbRoot = join(homedir(), '.cortextos', instanceId, 'orgs', canonicalOrg, 'knowledge-base');
  const secrets = loadSecretsEnv(frameworkRoot, canonicalOrg);
  return {
    ...process.env as Record<string, string>,
    ...secrets,
    CTX_ORG: canonicalOrg,
    CTX_AGENT_NAME: agent || '',
    CTX_INSTANCE_ID: instanceId,
    CTX_FRAMEWORK_ROOT: frameworkRoot,
    MMRAG_DIR: kbRoot,
    MMRAG_CHROMADB_DIR: join(kbRoot, 'chromadb'),
    MMRAG_CONFIG: join(kbRoot, 'config.json'),
  };
}

export interface KBQueryResult {
  content: string;
  source_file: string;
  agent_name?: string;
  org: string;
  score: number;
  doc_type: string;
}

export interface KBQueryResponse {
  results: KBQueryResult[];
  total: number;
  query: string;
  collection: string;
}

export type KBQueryErrorCode =
  | 'KB_QUERY_TIMEOUT'
  | 'KB_QUERY_SUBPROCESS_FAILED'
  | 'KB_QUERY_INVALID_OUTPUT';

/**
 * A query failure means the KB result is unknown, not empty.
 *
 * Keep this distinct from a successful KBQueryResponse with zero results so
 * CLI callers can return a non-zero status instead of confidently reporting
 * "No results found" when the Python child timed out, crashed, or emitted
 * output that could not be parsed.
 */
export class KBQueryError extends Error {
  constructor(
    public readonly code: KBQueryErrorCode,
    public readonly collection: string,
    message: string,
  ) {
    super(message);
    this.name = 'KBQueryError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function isExecTimeout(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  // Observed on Node 24/Windows with a real timed-out child: code=ETIMEDOUT,
  // signal=SIGTERM, status=null, partial stdout preserved, and `killed` is
  // undefined. Bind to the transport's actual discriminator; do not make a
  // mock-only `error.killed === true` assumption.
  const candidate = error as { code?: unknown };
  return candidate.code === 'ETIMEDOUT';
}

/**
 * Query the knowledge base.
 * Returns parsed JSON results when --json is used internally.
 */
export function queryKnowledgeBase(
  paths: BusPaths,
  question: string,
  options: {
    org: string;
    agent?: string;
    scope?: 'shared' | 'private' | 'all';
    collection?: string;
    topK?: number;
    threshold?: number;
    frameworkRoot: string;
    instanceId: string;
  },
): KBQueryResponse {
  const { agent, scope = 'all', topK = 5, threshold = 0.5, frameworkRoot, instanceId } = options;
  // Normalize once at the top so every downstream path join, env var, and
  // ChromaDB collection name uses the canonical filesystem casing. Without
  // this, `shared-acmecorp` and `shared-AcmeCorp` become two
  // distinct ChromaDB collections and a case-drifted query silently hits
  // the wrong one.
  const org = normalizeOrgName(frameworkRoot, options.org);

  const env = buildKBEnv(frameworkRoot, org, instanceId, agent);

  // UX safety net: if the KB is not configured for this org (no config.json
  // on disk yet), skip the python probe entirely and return empty results
  // with a visible warning. Previously the inner runQuery() try/catch would
  // swallow the Config-not-found error silently and the operator would see
  // "0 results" with no hint about WHY — indistinguishable from a legitimate
  // empty query against a configured KB. The warn-and-empty shape makes the
  // distinction obvious and actionable.
  if (!kbConfigured(env)) {
    console.warn(
      `[kb] Knowledge base not configured for org ${org}. Returning empty results — run setup to enable.`,
    );
    return { results: [], total: 0, query: question, collection: `shared-${org}` };
  }

  const pythonPath = getVenvPython(frameworkRoot);
  const mmragPath = join(frameworkRoot, 'knowledge-base', 'scripts', 'mmrag.py');

  // Query embedding/model startup measured 25–35s warm and over 120s cold,
  // so the original 30s cap killed healthy queries. Mirror the ingest timeout
  // contract: a minutes-scale finite default, an env override, and a floor
  // that prevents an accidental zero/tiny value from disabling reads.
  // Each collection queried by --scope all receives its own timeout budget.
  const KB_QUERY_TIMEOUT_FLOOR_MS = 1_000;
  const KB_QUERY_TIMEOUT_DEFAULT_MS = 300_000;
  const requestedTimeout = Number(process.env.KB_QUERY_TIMEOUT_MS);
  const queryTimeoutMs = Math.max(
    KB_QUERY_TIMEOUT_FLOOR_MS,
    Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? requestedTimeout
      : KB_QUERY_TIMEOUT_DEFAULT_MS,
  );

  // Determine which collections to query. An explicit --collection overrides
  // scope and targets exactly that collection — this is how the documented
  // memory protocol reads back the dedicated `memory-{agent}` collection it
  // ingests into. Without it, scope can only express the agent-/shared- pair.
  // The timeout budget above applies per collection either way.
  const collections: string[] = [];
  if (options.collection) {
    collections.push(options.collection);
  } else {
    switch (scope) {
      case 'shared':
        collections.push(`shared-${org}`);
        break;
      case 'private':
        collections.push(agent ? `agent-${agent}` : `shared-${org}`);
        break;
      case 'all':
        collections.push(`shared-${org}`);
        if (agent) collections.push(`agent-${agent}`);
        break;
    }
  }

  const runQuery = (col: string): string => {
    try {
      return execFileSync(pythonPath, [
        mmragPath, 'query', question,
        '--collection', col,
        '--top-k', String(topK),
        '--threshold', String(threshold),
        '--json',
      ], {
        encoding: 'utf-8',
        timeout: queryTimeoutMs,
        env,
        windowsHide: true,
      });
    } catch (error) {
      if (isExecTimeout(error)) {
        throw new KBQueryError(
          'KB_QUERY_TIMEOUT',
          col,
          `Knowledge base query timed out after ${queryTimeoutMs}ms for collection ${col}.`,
        );
      }
      throw new KBQueryError(
        'KB_QUERY_SUBPROCESS_FAILED',
        col,
        `Knowledge base query subprocess failed for collection ${col}.`,
      );
    }
  };

  const parseOutput = (output: string, col: string): KBQueryResult[] => {
    if (!output.trim()) {
      throw new KBQueryError(
        'KB_QUERY_INVALID_OUTPUT',
        col,
        `Knowledge base query returned empty output for collection ${col}.`,
      );
    }
    // mmrag.py --json outputs pretty-printed JSON; find and parse the JSON block
    const trimmed = output.trim();
    const jsonStart = trimmed.indexOf('{');
    if (jsonStart === -1) {
      throw new KBQueryError(
        'KB_QUERY_INVALID_OUTPUT',
        col,
        `Knowledge base query returned non-JSON output for collection ${col}.`,
      );
    }
    try {
      const raw = JSON.parse(trimmed.slice(jsonStart)) as {
        results?: Array<{ content?: string; result?: string; similarity?: number; source?: string; type?: string }>;
        result_count?: number;
        query?: string;
        collection?: string;
      };
      if (!Array.isArray(raw.results)) {
        throw new Error('results field missing');
      }
      return raw.results.map((r) => ({
        content: r.content || r.result || '',
        source_file: r.source || '',
        org,
        agent_name: agent,
        score: r.similarity ?? 0,
        doc_type: r.type || 'markdown',
      }));
    } catch {
      throw new KBQueryError(
        'KB_QUERY_INVALID_OUTPUT',
        col,
        `Knowledge base query returned invalid JSON for collection ${col}.`,
      );
    }
  };

  let allResults: KBQueryResult[] = [];
  let lastCollection = `shared-${org}`;
  for (const col of collections) {
    const output = runQuery(col);
    allResults = allResults.concat(parseOutput(output, col));
    lastCollection = col;
  }

  if (allResults.length > 0) {
    return {
      results: allResults,
      total: allResults.length,
      query: question,
      collection: collections.length === 1 ? lastCollection : `shared-${org}`,
    };
  }

  return {
    results: [],
    total: 0,
    query: question,
    collection: collections.length === 1 ? lastCollection : `shared-${org}`,
  };
}

/**
 * Ingest files into the knowledge base.
 */
export function ingestKnowledgeBase(
  paths: string[],
  options: {
    org: string;
    agent?: string;
    scope?: 'shared' | 'private';
    collection?: string;
    force?: boolean;
    frameworkRoot: string;
    instanceId: string;
  },
): void {
  const { agent, scope = 'shared', force, frameworkRoot, instanceId } = options;
  // Normalize once (see queryKnowledgeBase for rationale).
  const org = normalizeOrgName(frameworkRoot, options.org);

  const env = buildKBEnv(frameworkRoot, org, instanceId, agent);

  // Correctness fix: if the KB is not configured for this org, the underlying
  // python MMRAG tool exits with "Config not found. Run setup first" and
  // execFileSync (below, stdio: inherit) throws a non-zero-exit error. That
  // throw used to bubble up through the CLI action handler as an unhandled
  // exception, dumping a full Node stack trace on top of the python error
  // message — ugly and alarming for operators who were just running ingest
  // without setting up the KB first. Detect the missing-config state
  // up-front and warn-and-skip instead of letting execFileSync crash.
  if (!kbConfigured(env)) {
    console.warn(
      `[kb] Knowledge base not configured for org ${org}. Skipping ingest — ` +
      `run setup to enable (see HEARTBEAT.md step 10 for the config path).`,
    );
    return;
  }

  const pythonPath = getVenvPython(frameworkRoot);
  const mmragPath = join(frameworkRoot, 'knowledge-base', 'scripts', 'mmrag.py');

  // Determine collection name. An explicit --collection overrides the
  // scope-computed default: the documented memory protocol ingests memory into
  // a dedicated `memory-{agent}` collection (and queries it the same way), which
  // the scope shorthand can't express. Previously --collection was rejected as
  // an unknown option, so every agent's documented heartbeat memory-ingest
  // silently failed (exit 1, no ingest). Honoring it makes the CLI match the
  // docs. Falls back to the scope default when not provided.
  let collection: string;
  if (options.collection) {
    collection = options.collection;
  } else if (scope === 'private') {
    if (!agent) throw new Error('--agent or CTX_AGENT_NAME required for --scope private');
    collection = `agent-${agent}`;
  } else {
    collection = `shared-${org}`;
  }

  // Ensure chromadb dir exists
  const kbRoot = join(homedir(), '.cortextos', instanceId, 'orgs', org, 'knowledge-base');
  const chromaDir = join(kbRoot, 'chromadb');
  if (!existsSync(chromaDir)) {
    mkdirSync(chromaDir, { recursive: true });
  }

  console.log(`Ingesting into collection: ${collection}`);
  for (const p of paths) {
    console.log(`  Source: ${p}`);
  }

  const args = [mmragPath, 'ingest', ...paths, '--collection', collection];
  if (force) args.push('--force');

  // Multimodal PDF ingestion via Gemini Flash routinely takes 2–5 min for
  // documents over ~10 pages with images/tables. Two minutes was too low and
  // produced ETIMEDOUT mid-Gemini-call. Default 10 min, override via env,
  // floored at 60s so nobody accidentally sets it to 0 or a value smaller
  // than a single Gemini call needs.
  const KB_INGEST_TIMEOUT_FLOOR_MS = 60_000;
  const KB_INGEST_TIMEOUT_DEFAULT_MS = 600_000;
  const requestedTimeout = Number(process.env.KB_INGEST_TIMEOUT_MS);
  const ingestTimeoutMs = Math.max(
    KB_INGEST_TIMEOUT_FLOOR_MS,
    Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? requestedTimeout
      : KB_INGEST_TIMEOUT_DEFAULT_MS,
  );

  execFileSync(pythonPath, args, {
    encoding: 'utf-8',
    timeout: ingestTimeoutMs,
    env,
    stdio: 'inherit',
    windowsHide: true,
  });

  console.log(`\nIngest complete → collection: ${collection}`);
}

/**
 * Ensure the knowledge base directories exist for an org.
 *
 * `frameworkRoot` is required so the org name can be normalized to its
 * canonical filesystem casing — without that, a caller passing a drifted
 * name (e.g. "acmecorp") would create a ghost state dir identical
 * to the one this module was written to prevent.
 */
export function ensureKBDirs(instanceId: string, frameworkRoot: string, org: string): void {
  const canonicalOrg = normalizeOrgName(frameworkRoot, org);
  const kbRoot = join(homedir(), '.cortextos', instanceId, 'orgs', canonicalOrg, 'knowledge-base');
  const chromaDir = join(kbRoot, 'chromadb');
  if (!existsSync(chromaDir)) {
    mkdirSync(chromaDir, { recursive: true });
  }
}
