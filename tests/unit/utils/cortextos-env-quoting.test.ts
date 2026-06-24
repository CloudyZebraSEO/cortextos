/**
 * tests/unit/utils/cortextos-env-quoting.test.ts
 *
 * Pins the .cortextos-env backslash-strip bug (oracle task_1782277471808).
 *
 * writeCortextosEnv() writes <agentDir>/.cortextos-env, which bus/_ctx-env.sh
 * `source`s into the bash bus scripts. Pre-fix the values were UNQUOTED, so
 * bash `source` of a Windows path `CTX_ROOT=C:\Users\steve\.cortextos\default`
 * processed \U \s \. \d as escape sequences and dropped the backslashes ->
 * `C:Userssteve.cortextosdefault`.
 *
 * Fix: SINGLE-quote the values (idempotently). Single quotes make every char
 * literal in bash (unlike double quotes, which still expand $... and `...` —
 * both legal Windows path chars); an embedded single quote is emitted with the
 * POSIX `'\''` idiom, which parseEnvFile() decodes on the Node read path.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { writeCortextosEnv, parseEnvFile } from '../../../src/utils/env';
import type { CtxEnv } from '../../../src/types/index';

/**
 * Find a bash that can actually `source` a file located at a Windows temp path,
 * plus the path-converter that worked. Probed, not assumed: a plain POSIX/WSL
 * bash cannot open a `C:\...` path, so gating on `bash --version` alone yields
 * false failures (codex finding). Returns null -> the bash-source tests skip.
 */
function resolveBashSourcer(): { bash: string; toBashPath: (p: string) => string } | null {
  const bashes = [
    'bash',
    'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    'C:\\Program Files\\Git\\bin\\bash.exe',
    '/usr/bin/bash',
    '/bin/bash',
  ];
  const probeDir = mkdtempSync(join(tmpdir(), 'bash-probe-'));
  const probeFile = join(probeDir, 'p.env');
  writeFileSync(probeFile, "SENTINEL='ok'\n");
  try {
    for (const bash of bashes) {
      try {
        execFileSync(bash, ['--version'], { stdio: 'pipe' });
      } catch {
        continue; // not present
      }
      const converters: Array<(p: string) => string> = [
        (p) => {
          try {
            return execFileSync(bash, ['-c', `cygpath -u "${p}"`], { encoding: 'utf-8' }).trim();
          } catch {
            return '';
          }
        },
        (p) => p.replace(/\\/g, '/'),
        (p) => p,
      ];
      for (const toBashPath of converters) {
        const bp = toBashPath(probeFile);
        if (!bp) continue;
        try {
          const out = execFileSync(
            bash,
            ['-c', `set -a; . "${bp}"; set +a; printf '%s' "$SENTINEL"`],
            { encoding: 'utf-8' },
          );
          if (out.trim() === 'ok') return { bash, toBashPath };
        } catch {
          /* try next converter */
        }
      }
    }
    return null;
  } finally {
    try { rmSync(probeDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
const SOURCER = resolveBashSourcer();

/** `source` a written file and return the resolved value of each key. */
function bashSource(file: string, keys: string[]): Record<string, string> {
  const bp = SOURCER!.toBashPath(file);
  const script =
    `set -a; . "${bp}"; set +a; ` + keys.map((k) => `printf '%s\\n' "$${k}"`).join('; ');
  const out = execFileSync(SOURCER!.bash, ['-c', script], { encoding: 'utf-8' });
  const lines = out.split(/\r?\n/);
  const r: Record<string, string> = {};
  keys.forEach((k, i) => { r[k] = lines[i]; });
  return r;
}

// Windows-style backslash paths — the exact class bash `source` mangles.
const WIN_ENV: CtxEnv = {
  instanceId: 'default',
  ctxRoot: 'C:\\Users\\steve\\.cortextos\\default',
  frameworkRoot: 'C:\\Users\\steve\\cortextos',
  agentName: 'oracle',
  agentDir: 'C:\\Users\\steve\\cortextos\\orgs\\aunnix\\agents\\oracle',
  org: 'aunnix',
  projectRoot: 'C:\\Users\\steve\\cortextos',
};

const CTX_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['CTX_INSTANCE_ID', WIN_ENV.instanceId],
  ['CTX_ROOT', WIN_ENV.ctxRoot],
  ['CTX_FRAMEWORK_ROOT', WIN_ENV.frameworkRoot],
  ['CTX_AGENT_NAME', WIN_ENV.agentName],
  ['CTX_ORG', WIN_ENV.org],
  ['CTX_AGENT_DIR', WIN_ENV.agentDir],
  ['CTX_PROJECT_ROOT', WIN_ENV.projectRoot],
];

// Shell-metacharacter paths that are LEGAL on Windows (username in homedir):
// $, backtick, command-substitution, space, trailing backslash, single quote.
const META_PATHS: ReadonlyArray<readonly [string, string]> = [
  ['dollar', 'C:\\Users\\a$b\\.cortextos'],
  ['backtick', 'C:\\Users\\a`b\\.cortextos'],
  ['cmd-subst', 'C:\\Users\\$(whoami)\\.cortextos'],
  ['space', 'C:\\Users\\John Doe\\.cortextos'],
  ['trailing-backslash', 'C:\\Users\\steve\\dir\\'],
  ['single-quote', "C:\\Users\\O'Brien\\.cortextos"],
];

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ctxenv-quote-')); });
afterEach(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });

describe('writeCortextosEnv quoting (bash-source backslash-strip fix)', () => {
  it('(a) emits every CTX_* var single-quoted with backslashes intact', () => {
    writeCortextosEnv(dir, WIN_ENV);
    const text = readFileSync(join(dir, '.cortextos-env'), 'utf-8');
    for (const [key, val] of CTX_KEYS) {
      expect(text).toContain(`${key}='${val}'`);
    }
  });

  it('(c) parseEnvFile round-trips every CTX_* var (quotes stripped, value exact)', () => {
    writeCortextosEnv(dir, WIN_ENV);
    const parsed = parseEnvFile(join(dir, '.cortextos-env'));
    for (const [key, val] of CTX_KEYS) {
      expect(parsed[key]).toBe(val);
    }
  });

  it('(d) idempotent — a value already wrapped in a quote pair is not double-wrapped', () => {
    for (const wrap of ['"', "'"]) {
      const env: CtxEnv = { ...WIN_ENV, ctxRoot: `${wrap}${WIN_ENV.ctxRoot}${wrap}` };
      writeCortextosEnv(dir, env);
      expect(parseEnvFile(join(dir, '.cortextos-env'))['CTX_ROOT']).toBe(WIN_ENV.ctxRoot);
      expect(readFileSync(join(dir, '.cortextos-env'), 'utf-8')).toContain(
        `CTX_ROOT='${WIN_ENV.ctxRoot}'`,
      );
    }
  });

  for (const [label, p] of META_PATHS) {
    it(`(parse) round-trips a path containing ${label}`, () => {
      writeCortextosEnv(dir, { ...WIN_ENV, ctxRoot: p });
      expect(parseEnvFile(join(dir, '.cortextos-env'))['CTX_ROOT']).toBe(p);
    });
  }

  it.skipIf(!SOURCER)('(b) bash `source` preserves every CTX_* var intact (fails pre-fix)', () => {
    writeCortextosEnv(dir, WIN_ENV);
    const got = bashSource(join(dir, '.cortextos-env'), CTX_KEYS.map(([k]) => k));
    for (const [key, val] of CTX_KEYS) {
      expect(got[key], `${key} must survive bash source intact`).toBe(val);
    }
  });

  it.skipIf(!SOURCER)('(b2) bash `source` preserves shell-metacharacter paths literally', () => {
    for (const [label, p] of META_PATHS) {
      writeCortextosEnv(dir, { ...WIN_ENV, ctxRoot: p });
      const got = bashSource(join(dir, '.cortextos-env'), ['CTX_ROOT']);
      expect(got['CTX_ROOT'], `${label} must survive bash source literally`).toBe(p);
    }
  });
});
