import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { assertApprovedOutcome } from '../src/index.js';

it('requires the approved commit, tree and every byte of the description before publishing', () => {
  const text = 'Restore exports\n\ncafé\n';
  const candidate = { commit: 'a'.repeat(40), tree: 'b'.repeat(40) };
  const receipt = { ...candidate, revision: createHash('sha256').update(text).digest('hex') };
  expect(() => assertApprovedOutcome(candidate, receipt, Buffer.from(text))).not.toThrow();
  expect(() => assertApprovedOutcome(candidate, receipt, text.trimEnd())).toThrow('changed after review');
  expect(() => assertApprovedOutcome(candidate, receipt, text.normalize('NFD'))).toThrow('changed after review');
  for (const key of ['commit', 'tree'] as const)
    expect(() => assertApprovedOutcome({ ...candidate, [key]: 'c'.repeat(40) }, receipt, text)).toThrow('different reviewed change');
  expect(() => assertApprovedOutcome(candidate, undefined, text)).toThrow('approval');
});
