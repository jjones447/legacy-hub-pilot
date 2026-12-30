import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

test('governed deploy refuses invalid release evidence before provider writes', () => {
  execFileSync('python3', ['tests/governed-deploy-contract.py'], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
});

test('standing TEST rehearses baseline, Wall and rollback without provider calls', () => {
  execFileSync('python3', ['-B', 'tests/standing-test-contract.py'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
});

test('safe-path invocation resolves the reviewed mode and refuses a missing custodian', () => {
  assert.throws(() => execFileSync('python3', ['-I', '-B', 'scripts/governed_deploy.py',
    'standing-test', 'baseline', 'fixture', 'unused'], { stdio: 'pipe' }),
  error => error.status === 1 && error.stderr.toString().includes('authorized TEST launcher'));
});

test('staging is automatic and production credentials require a manual protected lane', () => {
  const workflows = new URL('../.github/workflows/', import.meta.url);
  const staging = readFileSync(new URL('legacy-staging.yml', workflows), 'utf8');
  const promote = readFileSync(new URL('legacy-promote.yml', workflows), 'utf8');
  assert.match(staging, /on:\n  push:\n    branches: \[main\]/);
  assert.match(staging, /environment: staging/);
  assert.match(staging, /LEGACY_SOURCE_REVIEW_BOTS: \$\{\{ vars\.LEGACY_SOURCE_REVIEW_BOTS \}\}/);
  assert.match(staging, /LEGACY_CF_DNS_READ_TOKEN: \$\{\{ secrets\.LEGACY_CF_DNS_READ_TOKEN \}\}/);
  assert.doesNotMatch(staging, /production|LEGACY_CF_D1_TOKEN|LEGACY_CF_R2_READ_TOKEN/);
  assert.match(promote, /on:\n  workflow_dispatch:/);
  assert.doesNotMatch(promote, /\n  push:/);
  assert.doesNotMatch(promote, /LEGACY_CF_DNS_READ_TOKEN/);
  assert.match(promote, /LEGACY_SOURCE_REVIEW_BOTS: \$\{\{ vars\.LEGACY_SOURCE_REVIEW_BOTS \}\}/);
  assert.match(promote, /github.ref == 'refs\/heads\/main'/);
  assert.match(promote, /vars.LEGACY_PRODUCTION_PROMOTION == 'true'/);
  assert.match(promote, /inputs.target == 'production' && 'production' \|\| 'test'/);
  const production = promote.slice(promote.indexOf('- name: Verify approval, backup'));
  const preparation = promote.slice(0, promote.indexOf('- name: Verify approval, backup'));
  assert.doesNotMatch(preparation, /LEGACY_CF_D1_TOKEN|LEGACY_CF_R2_READ_TOKEN/);
  assert.match(production, /if: inputs.target == 'production'[\s\S]*secrets.LEGACY_CF_D1_TOKEN/);
  assert.match(production, /if: inputs.target == 'production'[\s\S]*secrets.LEGACY_CF_R2_READ_TOKEN/);
});
