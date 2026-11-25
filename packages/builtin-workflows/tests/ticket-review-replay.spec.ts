import { expect, it } from 'vitest';
import { describeFinding, readTicketReview } from '../src/ticket-review.js';

const change = {
  check: 'cut', cut: 'Restore the public call', path: 'src/read.ts', startLine: 7, endLine: 8,
  safety: 'Keeps the success and failure paths.', confidence: 'high', unused: true,
  benefit: 'Keeps callers on one interface.', rule: 'Preserve public contracts.', linesRemoved: -1,
};
const result = (search: unknown) => JSON.stringify({
  findings: [{ ...change, searches: [search] }], highConfidenceLines: -1,
  wins: [], defer: [], keep: 'Keep the explicit failure path.',
});

it.each([
  { command: 'rg read', result: 'Two callers' },
  { command: 'rg read', scope: 'src/', result: 'Two callers' },
  { search: 'rg read', where: 'src/', result: 'Two callers' },
])('passes the reviewer’s recorded search, benefit and rule to the builder', search => {
  const report = readTicketReview(result(search), 'simplify');
  const note = describeFinding(report.findings[0]!);
  for (const value of [...Object.values(search), change.benefit, change.rule]) expect(note).toContain(value);
  expect(report.summary?.keep).toEqual(['Keep the explicit failure path.']);
  expect(report.summary?.highConfidenceLines).toBe(-1);
});

it('rejects an unused-code claim whose search has no result', () => {
  expect(() => readTicketReview(result({ command: 'rg read', result: '' }), 'simplify')).toThrow(/search/i);
});

it('includes the cited requirement in the repair instructions', () => {
  const issue = { check: 'brief', path: 'a.ts', startLine: 2, endLine: 2, issue: 'The header is empty',
    evidence: 'The file begins with a blank line', fix: 'Write the header first', requirement: 'Display the date' };
  const report = readTicketReview(JSON.stringify({ findings: [issue] }), 'spec');
  expect(describeFinding(report.findings[0]!)).toContain(issue.requirement);
});
