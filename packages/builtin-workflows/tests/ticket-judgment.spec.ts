import { expect, it } from 'vitest';
import { readTicketReview, readReviewItems, singletonItem } from '../src/ticket-review.js';
import { nextRound, emptyHistory } from '../src/ticket-judgment.js';

const defect = { check: 'quality', issue: 'Wrong header', evidence: 'It prints 42', fix: 'Print 43', path: 'main.ts', startLine: 4, endLine: 4 } as const;
it('flags a second return on the same file, stops cuts after two cuts-only rounds and pauses when defects stop reaching new lows', () => {
  const finding = { finding: defect, note: 'The header is wrong.' };
  const one = nextRound(emptyHistory(), [finding]);
  const two = nextRound(one.history, [finding]);
  expect(two.repeatedRequests).toHaveLength(1);
  expect(nextRound(one.history, [{finding:{...defect,path:'other.ts'},note:'Another file.'}]).repeatedRequests).toEqual([]);
  expect(nextRound(one.history, [{finding:{...defect,issue:'Output truncated',fix:'Avoid clipping the body'},note:'Unrelated issue.'}]).repeatedRequests).toEqual([]);
  expect(nextRound(two.history, [{ finding: { ...defect, startLine: 16, endLine: 17 }, note: 'Moved down' }]).repeatedRequests).toHaveLength(1);
  expect(nextRound(two.history, [{ finding: { ...defect, fix: 'Use a different implementation' }, note: 'Different repair' }]).revise).toEqual(['Different repair']);
  const distinct = (issue: string) => ({ finding: { ...defect, issue, fix: issue }, note: issue });
  expect(nextRound(nextRound(one.history, [distinct('Other')]).history, [distinct('Third')]).pause).toMatch(/two rounds/);
  const cut = { finding: { ...defect, check: 'cut' as const, cut: 'Remove duplicate', linesRemoved: 1, safety: 'Same output', unused: false, confidence: 'high' as const }, note: 'Remove duplicate' };
  const firstCut = nextRound(emptyHistory(), [cut]);
  const secondCut = nextRound(firstCut.history, [{ ...cut, finding: { ...cut.finding, cut: 'Remove wrapper' } }]);
  expect(nextRound(secondCut.history, [{ ...cut, finding: { ...cut.finding, cut: 'Remove alias' } }]).revise).toEqual([]);
});


it('assigns the named reviewer’s check and rejects a conflicting check', () => {
  const issue = { issue: 'No header', path: 'out.ts', startLine: 1, endLine: 1, evidence: 'Blank output', fix: 'Print the header' };
  const report = (finding: object) => JSON.stringify({ findings: [finding] });
  expect(readTicketReview(report(issue), 'spec').findings).toEqual([{ ...issue, check: 'brief' }]);
  expect(readTicketReview(report(issue), 'standards').findings).toEqual([{ ...issue, check: 'quality' }]);
  expect(() => readTicketReview(report({ ...issue, check: 'cut' }), 'spec')).toThrow(/only brief/);
});

it('keeps each reviewer’s evidence when two findings ask for the same repair in one round', () => {
  const round = nextRound(emptyHistory(), [
    { finding: defect, note: 'The first example fails.' },
    { finding: { ...defect, evidence: 'A different example also fails.' }, note: 'The second example fails.' },
  ]);
  expect(round.revise).toEqual(['The first example fails.', 'The second example fails.']);
  expect(Object.values(round.history.repeats).map(item => item.count)).toEqual([1]);
});


it('orders synthesis by the item check and counts a merged brief repair as a defect even when its first source was a cut', () => {
  const cut = { check: 'cut' as const, cut: 'Remove the old heading', path: 'main.ts', startLine: 4, endLine: 4,
    safety: 'Heading is replaced', confidence: 'high' as const, unused: false, linesRemoved: 1 };
  const items = readReviewItems({ items: [
    singletonItem(cut, 'F1'), { ...singletonItem(defect, 'F2'), sources: ['F3', 'F2'], check: 'brief' },
  ] }, ['F1', 'F2', 'F3']);
  expect(items.map(item => item.check)).toEqual(['brief', 'cut']);
  const round = nextRound({ ...emptyHistory(), cutsOnly: 2 }, [{ finding: cut, check: items[0]!.check, note: 'Restore the required heading' }]);
  expect(round.revise).toEqual(['Restore the required heading']);
  expect(round.history.cutsOnly).toBe(0);
});

it('preserves an unlocated cut without manufacturing a citation when synthesis falls back', () => {
  const source = { check: 'cut' as const, cut: 'Review logging policy', safety: 'Observation only', confidence: 'low' as const, unused: false, linesRemoved: 0 };
  expect(singletonItem(source, 'F1')).toMatchObject({ sources: ['F1'], path: null, startLine: null, endLine: null });
});

it.each([
  [['F1'], []], [['F1','F1'], []], [['F1','F3'], []], [['F1','F2'], ['F3']], [['F1','F2'], ['F1']],
])('rejects incomplete source coverage or invalid contradiction references', (sources, contradicts) => {
  expect(() => readReviewItems({ items: [{ ...singletonItem(defect, 'F1'), sources, contradicts }] }, ['F1','F2'])).toThrow();
});
