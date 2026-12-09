import { expect, it } from 'vitest';
import { projectPlanComparison } from '../src/plan-comparison.js';
it('prefers structured wording, including empty descriptions, and can recover old requests', () => {
  const changes = [{ kind: 'drop' }, { kind: 'new' }] as const;
  const old =
    '### 1. Drop EX-7 — Title\n\n**Current wording**\n\nTitle\n\nFirst paragraph.\n\nSecond paragraph.\n\n**Reason** Superseded.';
  expect(projectPlanComparison(changes, old)).toEqual({
    proposalLabels: ['EX-7 — Title', null],
    proposalBefore: [{ title: 'Title', brief: 'First paragraph.\n\nSecond paragraph.' }, null],
  });
  const saved = {
    proposalLabels: ['EX-7 — Exact', null],
    proposalBefore: [{ title: 'Exact', brief: '' }, null],
  };
  expect(projectPlanComparison(changes, old, saved)).toEqual(saved);
});
