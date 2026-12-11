import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const reader = new URL('../../scripts/pnp-growth-receipts.mjs', import.meta.url);
for (const rows of [[], [{ id: 'a'.repeat(64), channel: 'instagram', at: '2026-12-09' }]]) {
  test(`reports ${rows.length} validated receipts to the ledger workflow`, () => {
    const cwd = mkdtempSync(join(tmpdir(), 'studio-receipts-'));
    const output = join(cwd, 'output');
    const mock = 'globalThis.fetch = async () => Response.json(' + JSON.stringify(rows) + ')';
    const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mock), reader.pathname], {
      cwd, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: output, PNP_JOB_SECRET: 'fixture' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(output, 'utf8').trim(), 'count=' + rows.length);
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'data/ledger/porch-and-party-posted.json'), 'utf8')), rows.map(({channel,id,at}) => ({channel,id,at})));
    if (rows.length === 0) assert.match(result.stdout, /NO_POSTS_TO_LEDGER/);
  });
}
