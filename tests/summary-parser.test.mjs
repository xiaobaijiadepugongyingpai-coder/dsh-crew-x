import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SUMMARY_TYPES,
  appendSummaryContract,
  parseWorkerSummary,
} from '../src/summary-parser.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

test('summary-parser.mjs keeps strict realm isolation (zero @deepseek-ai/* imports)', () => {
  const src = readFileSync(join(ROOT, 'src', 'summary-parser.mjs'), 'utf8');
  assert.equal(/(?:from|import\s*\()\s*['"]@deepseek-ai\//.test(src), false);
});

test('appendSummaryContract appends permission-specific contract and is idempotent', () => {
  const roOnce = appendSummaryContract('Audit src/server.mjs for leaks.', { permission: 'read-only' });
  assert.match(roOnce, /\bVERDICT\b/);
  assert.match(roOnce, /\bFINDINGS\b/);
  assert.doesNotMatch(roOnce, /\bCHANGED\b/);
  assert.equal(appendSummaryContract(roOnce, { permission: 'read-only' }), roOnce);

  // Lowercase prose mentioning verdict/findings still receives the formal contract.
  const prose = appendSummaryContract('Please share your verdict and findings.', { permission: 'read-only' });
  assert.match(prose, /\bVERDICT:/);
  assert.match(prose, /\bFINDINGS:/);

  // Uppercase prose discussing VERDICT / FINDINGS (e.g. auditing summary-parser.mjs)
  // must STILL receive the formal contract when not formatted as line-leading headers.
  const selfAuditRo = appendSummaryContract(
    'Review src/summary-parser.mjs for VERDICT and FINDINGS parsing edge cases (including `VERDICT:` inline).',
    { permission: 'read-only' },
  );
  assert.match(selfAuditRo, /Report format requirement/);
  assert.equal(appendSummaryContract(selfAuditRo, { permission: 'read-only' }), selfAuditRo);

  // Task that already specifies line-leading contract headers is not duplicated.
  const preContractRo = 'Check foo.mjs.\nVERDICT: PASS|FAIL\nFINDINGS:\n- none';
  assert.equal(appendSummaryContract(preContractRo, { permission: 'read-only' }), preContractRo);

  for (const perm of ['workspace-write', 'auto', 'full-access', undefined]) {
    const implOnce = appendSummaryContract('Update src/a.mjs and run npm test.', { permission: perm });
    assert.match(implOnce, /\bCHANGED\b/);
    assert.match(implOnce, /\bVERIFIED\b/);
    assert.match(implOnce, /\bUNVERIFIED\b/);
    assert.doesNotMatch(implOnce, /\bFINDINGS\b/);
    assert.equal(appendSummaryContract(implOnce, { permission: perm }), implOnce);
  }

  // Uppercase prose discussing CHANGED / VERIFIED / UNVERIFIED still receives the contract.
  const selfAuditImpl = appendSummaryContract(
    'Update README.md documentation for CHANGED, VERIFIED, and UNVERIFIED sections.',
    { permission: 'workspace-write' },
  );
  assert.match(selfAuditImpl, /Report format requirement/);
  assert.equal(appendSummaryContract(selfAuditImpl, { permission: 'workspace-write' }), selfAuditImpl);

  const preContractImpl = 'Fix bar.\nCHANGED:\n- a\nVERIFIED:\n- b\nUNVERIFIED:\n- none';
  assert.equal(appendSummaryContract(preContractImpl, { permission: 'workspace-write' }), preContractImpl);
});

test('parseWorkerSummary parses read-only summary blocks with findings or - none', () => {
  const cleanPass = [
    'VERDICT: PASS',
    'FINDINGS:',
    '- none',
    '',
    'All checks look good across the repository.',
  ].join('\n');

  const parsedPass = parseWorkerSummary(cleanPass, { permission: 'read-only' });
  assert.equal(parsedPass.summary_missing, false);
  assert.equal(parsedPass.summary.type, SUMMARY_TYPES.READ_ONLY);
  assert.equal(parsedPass.summary.verdict, 'PASS');
  assert.deepEqual(parsedPass.summary.findings, []);
  assert.match(parsedPass.summary.raw, /^VERDICT: PASS/);
  assert.doesNotMatch(parsedPass.summary.raw, /All checks look good/);

  const withFindings = [
    '   ',
    'VERDICT: FAIL',
    '',
    'FINDINGS:',
    '- [high] src/server.mjs:42 | missing input validation | validate path before resolve',
    '- [low] src/jobs.mjs:12 | unused helper | remove dead code',
    '',
    'Extra notes below.',
  ].join('\r\n');

  const parsedFail = parseWorkerSummary(withFindings, { permission: 'read-only' });
  assert.equal(parsedFail.summary_missing, false);
  assert.equal(parsedFail.summary.verdict, 'FAIL');
  assert.deepEqual(parsedFail.summary.findings, [
    '[high] src/server.mjs:42 | missing input validation | validate path before resolve',
    '[low] src/jobs.mjs:12 | unused helper | remove dead code',
  ]);
});

test('parseWorkerSummary tolerates leading Markdown code fences and whitespace', () => {
  const fencedRo = [
    '',
    '```text',
    'VERDICT: PASS',
    'FINDINGS:',
    '- none',
    '```',
    '',
    'Detailed analysis follows.',
  ].join('\n');

  const resRo = parseWorkerSummary(fencedRo, { permission: 'read-only' });
  assert.equal(resRo.summary_missing, false);
  assert.equal(resRo.summary.type, 'read-only');
  assert.equal(resRo.summary.verdict, 'PASS');
  assert.deepEqual(resRo.summary.findings, []);

  const fencedImpl = [
    '  ```markdown',
    'CHANGED:',
    '- src/summary-parser.mjs',
    '- tests/summary-parser.test.mjs',
    '',
    'VERIFIED:',
    '- node --test tests/summary-parser.test.mjs (pass)',
    'UNVERIFIED:',
    '- none',
    '```  ',
  ].join('\n');

  const resImpl = parseWorkerSummary(fencedImpl, { permission: 'auto' });
  assert.equal(resImpl.summary_missing, false);
  assert.equal(resImpl.summary.type, 'implementation');
  assert.deepEqual(resImpl.summary.changed, ['src/summary-parser.mjs', 'tests/summary-parser.test.mjs']);
  assert.deepEqual(resImpl.summary.verified, ['node --test tests/summary-parser.test.mjs (pass)']);
  assert.deepEqual(resImpl.summary.unverified, []);
});

test('parseWorkerSummary tolerates short opening preamble before plain or fenced summary blocks', () => {
  const proseFirstRo = 'Here is what I found:\n\nVERDICT: PASS\nFINDINGS:\n- none\n\nDetails below.';
  const resRo = parseWorkerSummary(proseFirstRo, { permission: 'read-only' });
  assert.equal(resRo.summary_missing, false);
  assert.equal(resRo.summary.type, SUMMARY_TYPES.READ_ONLY);
  assert.equal(resRo.summary.verdict, 'PASS');
  assert.deepEqual(resRo.summary.findings, []);

  const zhPreambleImpl = [
    '已完成修改，以下是总结：',
    '',
    'CHANGED:',
    '- src/summary-parser.mjs',
    'VERIFIED:',
    '- node --test tests/summary-parser.test.mjs (pass)',
    'UNVERIFIED:',
    '- none',
  ].join('\n');
  const resImpl = parseWorkerSummary(zhPreambleImpl, { permission: 'workspace-write' });
  assert.equal(resImpl.summary_missing, false);
  assert.equal(resImpl.summary.type, SUMMARY_TYPES.IMPLEMENTATION);
  assert.deepEqual(resImpl.summary.changed, ['src/summary-parser.mjs']);

  const preambleThenFence = [
    '审查完成，摘要如下：',
    '',
    '```markdown',
    'VERDICT: FAIL',
    'FINDINGS:',
    '- [high] src/a.mjs:10 | bug | fix',
    '```',
  ].join('\n');
  const resFenced = parseWorkerSummary(preambleThenFence, { permission: 'read-only' });
  assert.equal(resFenced.summary_missing, false);
  assert.equal(resFenced.summary.verdict, 'FAIL');
  assert.deepEqual(resFenced.summary.findings, ['[high] src/a.mjs:10 | bug | fix']);
});

test('parseWorkerSummary marks missing, deeply buried, or malformed summary blocks as summary_missing: true', () => {
  assert.deepEqual(parseWorkerSummary('', { permission: 'read-only' }), {
    summary: null,
    summary_missing: true,
  });

  // A summary-like snippet buried after long prose (> 8 non-empty lines) must NOT match.
  const buriedAfterLongProse = [
    ...Array.from({ length: 10 }, (_, idx) => `Detailed paragraph line ${idx + 1}.`),
    '',
    'VERDICT: PASS',
    'FINDINGS:',
    '- none',
  ].join('\n');
  assert.deepEqual(parseWorkerSummary(buriedAfterLongProse, { permission: 'read-only' }), {
    summary: null,
    summary_missing: true,
  });

  // A summary-like snippet appearing after an unrelated code block must NOT match.
  const afterCodeSnippet = [
    'Look at this code:',
    '```js',
    'const x = 1;',
    '```',
    'VERDICT: PASS',
    'FINDINGS:',
    '- none',
  ].join('\n');
  assert.deepEqual(parseWorkerSummary(afterCodeSnippet, { permission: 'read-only' }), {
    summary: null,
    summary_missing: true,
  });

  // Empty FINDINGS or missing VERDICT value is incomplete.
  assert.equal(parseWorkerSummary('VERDICT: PASS\nFINDINGS:\n', { permission: 'read-only' }).summary_missing, true);
  assert.equal(parseWorkerSummary('VERDICT:\nFINDINGS:\n- none', { permission: 'read-only' }).summary_missing, true);

  // Implementation missing UNVERIFIED or having wrong block type is incomplete.
  const missingUnverified = 'CHANGED:\n- src/a.mjs\nVERIFIED:\n- npm test';
  assert.equal(parseWorkerSummary(missingUnverified, { permission: 'workspace-write' }).summary_missing, true);
  assert.equal(parseWorkerSummary('VERDICT: PASS\nFINDINGS:\n- none', { permission: 'workspace-write' }).summary_missing, true);

  // Auto-detection without permission still parses valid blocks and rejects plain prose.
  assert.equal(parseWorkerSummary('VERDICT: PASS\nFINDINGS:\n- none').summary_missing, false);
  assert.equal(parseWorkerSummary('CHANGED:\n- none\nVERIFIED:\n- none\nUNVERIFIED:\n- none').summary_missing, false);
  assert.equal(parseWorkerSummary('just some plain prose').summary_missing, true);
});
