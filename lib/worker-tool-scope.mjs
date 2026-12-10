#!/usr/bin/env node
/**
 * worker-tool-scope.mjs — least-privilege tool scope for headless Claude workers.
 *
 * SECURITY HARDENING (fork). Upstream launched batch workers with
 * `claude -p --dangerously-skip-permissions`. Those workers read job postings
 * fetched from the open web, so a prompt injection hidden in a posting could
 * run ANY shell command on the user's machine. This module replaces that with
 * an explicit allowlist:
 *
 *   - Read, Glob, Grep                 → read files
 *   - Write, Edit, MultiEdit           → write reports, CVs, tracker TSVs
 *   - WebFetch, WebSearch              → read job postings
 *   - Bash(node <script>.mjs:*)        → ONLY this project's own top-level scripts,
 *                                        by relative and absolute path
 *
 * Everything else is denied: free-form Bash (curl, rm, ssh, `node -e`…), Task
 * (sub-agents), NotebookEdit, scripts that install software or call other
 * agents (NEVER_ALLOWED_SCRIPTS), and writes to code, config, secrets, .git and
 * .claude (PROTECTED_PATHS), so a worker cannot rewrite a script and then run
 * it. MCP servers are excluded by `--strict-mcp-config`.
 *
 * Escape hatch: CAREER_OPS_UNSAFE_SKIP_PERMISSIONS=1 restores the upstream
 * behaviour, with a loud warning. Use it only inside a disposable container.
 *
 * CLI:
 *   node lib/worker-tool-scope.mjs --allowed      # comma-separated allowlist
 *   node lib/worker-tool-scope.mjs --disallowed   # comma-separated denylist
 *   node lib/worker-tool-scope.mjs --args         # NUL-separated claude flags
 *   node lib/worker-tool-scope.mjs --unsafe       # exit 0 if the escape hatch is on
 */

import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './is-main-module.mjs';

const CODE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Script names a worker may never run, even though they live at the top level. */
export const NEVER_ALLOWED_SCRIPTS = Object.freeze(new Set([
  // Pulls code from the network and re-executes it.
  'update-system.mjs',
  // Launch further agents or a browser on the user's desktop.
  'batch-tailor.mjs',
  'batch-evaluate-gemini.mjs',
  'openrouter-runner.mjs',
  'rank-pipeline.mjs',
  'hired-share.mjs',
  'community-asks.mjs',
  'manifesto.mjs',
  // Long-running local servers.
  'capture-server.mjs',
  // Third-party integrations holding the user's tokens.
  'plugins.mjs',
  // Backups and wholesale rewrites of user data.
  'backup.mjs',
  // Download and install software or plugins from the network.
  'plugin-install.mjs',
  'install-latex-engine.mjs',
  // Developer tooling: spawn many processes, call model APIs, rewrite the checkout.
  'test-all.mjs',
  'upgrade-tests.mjs',
  'updater-migration-tests.mjs',
  'eval-golden.mjs',
  'gemini-eval.mjs',
]));

export const BASE_ALLOWED = Object.freeze(['Read', 'Glob', 'Grep', 'Write', 'Edit', 'MultiEdit', 'WebFetch', 'WebSearch']);
export const ALWAYS_DENIED = Object.freeze(['Task', 'NotebookEdit']);

/**
 * Paths a worker may never write. Without these, an injected posting could
 * overwrite an allowlisted script (or portals.yml, whose `parser.command` runs a
 * program) and then run it through an allowed `node …mjs` rule. Edit rules
 * cover every file-editing tool; Write rules are listed too for older CLIs.
 */
export const PROTECTED_PATHS = Object.freeze([
  '**/*.mjs', '**/*.js', '**/*.cjs', '**/*.ts', '**/*.sh', '**/*.ps1', '**/*.go',
  '**/package.json', '**/package-lock.json', '**/.npmrc',
  '**/.env', '**/.env.*', '**/.envrc',
  'portals.yml', 'config/**', 'plugins/**', 'plugins.local/**', 'providers/**',
  '.claude/**', '.git/**', '.github/**', 'hooks/**',
  'AGENTS.md', 'CLAUDE.md', 'modes/_shared.md', 'batch/batch-prompt*.md',
]);

export function protectedPathRules() {
  return PROTECTED_PATHS.flatMap((p) => [`Edit(${p})`, `Write(${p})`]);
}

/** A script name is safe to put inside a permission rule only if it is a plain file name. */
const SAFE_SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.mjs$/;

/**
 * The project's runnable top-level scripts.
 * @param {string} [root]
 * @returns {string[]}
 */
export function workerScripts(root = CODE_ROOT) {
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isFile() && SAFE_SCRIPT_NAME.test(d.name) && !NEVER_ALLOWED_SCRIPTS.has(d.name))
    .map((d) => d.name)
    .sort();
}

/**
 * Bash permission rules: one prefix rule per script, relative and absolute.
 * Claude Code checks every sub-command of a compound command (`a && b`, `a | b`)
 * against these rules, so chaining an allowed script with `curl` is still denied.
 * @param {string} [root]
 * @returns {string[]}
 */
export function bashRules(root = CODE_ROOT) {
  const rules = [];
  for (const name of workerScripts(root)) {
    rules.push(`Bash(node ${name}:*)`);
    if (!/[\s,()]/.test(root)) rules.push(`Bash(node ${join(root, name)}:*)`);
  }
  return rules;
}

/** @param {string} [root] */
export function allowedTools(root = CODE_ROOT) {
  return [...BASE_ALLOWED, ...bashRules(root)].join(',');
}

export function disallowedTools() {
  return [...ALWAYS_DENIED, ...protectedPathRules()].join(',');
}

/** @param {NodeJS.ProcessEnv} [env] */
export function unsafeSkipPermissions(env = process.env) {
  return env.CAREER_OPS_UNSAFE_SKIP_PERMISSIONS === '1';
}

export const UNSAFE_WARNING =
  'career-ops: WARNING — CAREER_OPS_UNSAFE_SKIP_PERMISSIONS=1: workers run with every permission skipped. ' +
  'A prompt injection in a job posting can run any command on this machine. Use only inside a disposable container.';

/**
 * Claude CLI flags that scope a headless worker.
 * @param {{ root?: string, env?: NodeJS.ProcessEnv, addDirs?: string[] }} [opts]
 * @returns {string[]}
 */
export function claudeWorkerPermissionArgs({ root = CODE_ROOT, env = process.env, addDirs = [] } = {}) {
  if (unsafeSkipPermissions(env)) return ['--dangerously-skip-permissions'];
  const args = [
    '--permission-mode', 'acceptEdits',
    '--allowedTools', allowedTools(root),
    '--disallowedTools', disallowedTools(),
  ];
  for (const dir of addDirs) if (dir) args.push('--add-dir', dir);
  return args;
}

if (isMainModule(import.meta.url)) {
  const flag = process.argv[2];
  const usage = 'usage: node lib/worker-tool-scope.mjs --allowed | --disallowed | --args [add-dir…] | --unsafe | --help';
  if (flag === '--help' || flag === '-h') console.log(`${usage}\n\nPrints the least-privilege tool scope for headless Claude workers.`);
  else if (flag === '--allowed') process.stdout.write(allowedTools());
  else if (flag === '--disallowed') process.stdout.write(disallowedTools());
  else if (flag === '--args') process.stdout.write(claudeWorkerPermissionArgs({ addDirs: process.argv.slice(3) }).join('\0'));
  else if (flag === '--unsafe') process.exitCode = unsafeSkipPermissions() ? 0 : 1;
  else {
    console.error(usage);
    process.exitCode = 1;
  }
}
