// tests/update-repo-source.test.mjs — updates come from this fork unless
// CAREER_OPS_UPDATE_REPO names another valid owner/repo (fork hardening).
// Run:  node --test tests/update-repo-source.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_UPDATE_REPO, resolveUpdateRepo } from '../update-system.mjs';

test('defaults to the fork, not upstream', () => {
  assert.equal(DEFAULT_UPDATE_REPO, 'jpdr1443/career-ops');
  assert.equal(resolveUpdateRepo(undefined), DEFAULT_UPDATE_REPO);
  assert.equal(resolveUpdateRepo(''), DEFAULT_UPDATE_REPO);
});

test('accepts a plain owner/repo override', () => {
  assert.equal(resolveUpdateRepo('career-ops-hq/career-ops'), 'career-ops-hq/career-ops');
});

test('rejects anything that could reshape the URL', () => {
  for (const bad of ['evil.com/x/y', 'a/b/c', 'https://github.com/a/b', 'a/b?x=1', 'a/b#c', '../a/b', 'a /b', 'a/b@evil']) {
    assert.equal(resolveUpdateRepo(bad), DEFAULT_UPDATE_REPO, bad);
  }
});
