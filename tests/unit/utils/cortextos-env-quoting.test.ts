/**
 * tests/unit/utils/cortextos-env-quoting.test.ts
 *
 * Pins the .cortextos-env backslash-strip bug (oracle task_1782277471808).
 *
 * writeCortextosEnv() writes <agentDir>/.cortextos-env, which bus/_ctx-env.sh
 * `source`s. Pre-fix the values were UNQUOTED, so bash `source` of a Windows
 * path `CTX_ROOT=C:\Users\steve\.cortextos\default` processed \U \s \. \d as
 * escape sequences and dropped the backslashes -> `C:Userssteve.cortextosdefault`.
 *
 * Fix: double-quote the values (idempotently). Inside double quotes bash treats
 * `\` as literal except before $ ` " \ newline, so a drive path is preserved;
 * parseEnvFile() already strips the surrounding quotes on the Node read path.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { writeCortextosEnv, parseEnvFile } from '../../../src/utils/env';
import type { CtxEnv } from '../../../src/types/index';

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

// [env-file key, expected value] for all 7 CTX_* vars writeCortextosEnv emits.
const CTX_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['CTX_INSTANCE_ID', WIN_ENV.instanceId],
  ['CTX_ROOT', WIN_ENV.ctxRoot],
  ['CTX_FRAMEWORK_ROOT', WIN_ENV.frameworkRoot],
  ['CTX_AGENT_NAME', WIN_ENV.agentName],
  ['CTX_ORG', WIN_ENV.org],
  ['CTX_AGENT_DIR', WIN_ENV.agentDir],
  ['CTX_PROJECT_ROOT', WIN_ENV.projectRoot],
];

function findBash(): string | null {
  const candidates = [
    'bash',
    'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    'C:\\Program Files\\Git\\bin\\bash.exe',
    '/usr/bin/bash',
    '/bin/bash',
  ];
  for (const b of candidates) {
    try {
      execFileSync(b, ['--version'], { stdio: 'pipe' });
      return b;
    } catch {
      /* keep trying */
    }
  }
  return null;
}
const BASH = findBash();

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ctxenv-quote-'));
});
afterEach(() => {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('writeCortextosEnv quoting (bash-source backslash-strip fix)', () => {
  it('(a) emits every CTX_* var double-quoted with backslashes intact', () => {
    writeCortextosEnv(dir, WIN_ENV);
    const text = readFileSync(join(dir, '.cortextos-env'), 'utf-8');
    for (const [key, val] of CTX_KEYS) {
      expect(text).toContain(`${key}="${val}"`);
    }
  });

  it('(c) parseEnvFile round-trips every CTX_* var (quotes stripped, value exact)', () => {
    writeCortextosEnv(dir, WIN_ENV);
    const parsed = parseEnvFile(join(dir, '.cortextos-env'));
    for (const [key, val] of CTX_KEYS) {
      expect(parsed[key]).toBe(val);
    }
  });

  it('(d) idempotent — an already-quoted value is not double-quoted', () => {
    const preQuoted: CtxEnv = { ...WIN_ENV, ctxRoot: `"${WIN_ENV.ctxRoot}"` };
    writeCortextosEnv(dir, preQuoted);
    const text = readFileSync(join(dir, '.cortextos-env'), 'utf-8');
    expect(text).toContain(`CTX_ROOT="${WIN_ENV.ctxRoot}"`);
    expect(text).not.toContain('CTX_ROOT=""'); // no empty/double-wrap
    expect(parseEnvFile(join(dir, '.cortextos-env'))['CTX_ROOT']).toBe(WIN_ENV.ctxRoot);
  });

  it.skipIf(!BASH)('(b) bash `source` preserves every CTX_* var intact (fails pre-fix)', () => {
    writeCortextosEnv(dir, WIN_ENV);
    // The file CONTENT keeps backslashes (that is under test); only the PATH we
    // hand to bash is forward-slashed so Git-bash can open it.
    const bashFile = join(dir, '.cortextos-env').replace(/\\/g, '/');
    const keys = CTX_KEYS.map(([k]) => k);
    const script =
      `set -a; . "${bashFile}"; set +a; ` +
      keys.map((k) => `printf '%s\\n' "$${k}"`).join('; ');
    const out = execFileSync(BASH as string, ['-c', script], { encoding: 'utf-8' });
    const lines = out.split(/\r?\n/);
    CTX_KEYS.forEach(([key, val], i) => {
      expect(lines[i], `${key} must survive bash source intact`).toBe(val);
    });
  });
});
