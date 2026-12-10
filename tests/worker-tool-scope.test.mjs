// tests/worker-tool-scope.test.mjs — headless workers get a least-privilege
// allowlist instead of blanket approval (fork security hardening).
// Run:  node --test tests/worker-tool-scope.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './helpers.mjs';
import {
  allowedTools,
  claudeWorkerPermissionArgs,
  disallowedTools,
  NEVER_ALLOWED_SCRIPTS,
  workerScripts,
} from '../lib/worker-tool-scope.mjs';

test('no free-form shell: every Bash rule names one project script', () => {
  const bash = allowedTools().split(',').filter((t) => t.startsWith('Bash'));
  assert.ok(bash.length > 20);
  for (const rule of bash) assert.match(rule, /^Bash\(node (?:\/[^,()\s]+\/)?[A-Za-z0-9][A-Za-z0-9._-]*\.mjs:\*\)$/, rule);
  assert.ok(!allowedTools().split(',').includes('Bash'), 'bare Bash would allow any command');
});

test('scripts that install software, update the checkout or spawn agents are never allowed', () => {
  const scripts = workerScripts();
  for (const name of NEVER_ALLOWED_SCRIPTS) assert.ok(!scripts.includes(name), name);
  assert.ok(scripts.includes('generate-pdf.mjs'));
  assert.ok(scripts.includes('merge-tracker.mjs'));
});

test('code, config, secrets, .git and .claude are write-protected', () => {
  const denied = disallowedTools().split(',');
  for (const rule of ['Task', 'Edit(**/*.mjs)', 'Write(**/*.mjs)', 'Edit(**/.env)', 'Edit(portals.yml)', 'Edit(config/**)', 'Edit(.claude/**)', 'Edit(.git/**)']) {
    assert.ok(denied.includes(rule), rule);
  }
});

test('the escape hatch is off unless explicitly set', () => {
  assert.ok(!claudeWorkerPermissionArgs({ env: {} }).includes('--dangerously-skip-permissions'));
  assert.ok(!claudeWorkerPermissionArgs({ env: { CAREER_OPS_UNSAFE_SKIP_PERMISSIONS: 'true' } }).includes('--dangerously-skip-permissions'));
  assert.deepEqual(claudeWorkerPermissionArgs({ env: { CAREER_OPS_UNSAFE_SKIP_PERMISSIONS: '1' } }), ['--dangerously-skip-permissions']);
});

test('--add-dir carries the data root', () => {
  const args = claudeWorkerPermissionArgs({ env: {}, addDirs: ['/data/root'] });
  assert.deepEqual(args.slice(-2), ['--add-dir', '/data/root']);
});

test('the batch runner and batch-tailor use the scope', () => {
  const runner = readFileSync(join(ROOT, 'batch', 'batch-runner.sh'), 'utf8');
  assert.match(runner, /worker-tool-scope\.mjs" --args/);
  const tailor = readFileSync(join(ROOT, 'batch-tailor.mjs'), 'utf8');
  assert.match(tailor, /claudeWorkerPermissionArgs\(/);
});
