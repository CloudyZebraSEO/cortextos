#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const skillDir = process.argv[2];

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

if (!skillDir) fail('skill directory argument is required');

let content;
try {
  content = readFileSync(join(skillDir, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
} catch {
  fail('SKILL.md not found');
}

const match = content.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
if (!match) fail('Invalid frontmatter format');

const rootEntries = match[1]
  .split('\n')
  .filter(line => line.length > 0 && !/^\s/.test(line))
  .map(line => {
    const separator = line.indexOf(':');
    if (separator <= 0) fail(`Invalid frontmatter line: ${line}`);
    return [line.slice(0, separator).trim(), line.slice(separator + 1).trim()];
  });

const frontmatter = new Map(rootEntries);
const allowed = new Set(['name', 'description', 'license', 'allowed-tools', 'metadata']);
const unexpected = [...frontmatter.keys()].filter(key => !allowed.has(key));
if (unexpected.length > 0) {
  fail(`Unexpected key(s) in SKILL.md frontmatter: ${unexpected.sort().join(', ')}`);
}

const name = frontmatter.get('name');
if (!name) fail("Missing 'name' in frontmatter");
if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
  fail(`Name '${name}' should be hyphen-case (lowercase letters, digits, and hyphens only)`);
}
if (!frontmatter.get('description')) fail("Missing 'description' in frontmatter");

process.stdout.write('Skill is valid!\n');
