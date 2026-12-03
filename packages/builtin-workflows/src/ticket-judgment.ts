import { createHash } from 'node:crypto';
import type { TicketFinding } from './ticket-review.js';

export interface RoundHistory {
  lowest?: number;
  stalled: number;
  cutsOnly: number;
  repeats: Record<string, { count: number; first: TicketFinding; note: string }>;
  failedCheck?: { name: string; count: number };
}
export const emptyHistory = (): RoundHistory => ({ stalled: 0, cutsOnly: 0, repeats: {} });
export interface JudgedFinding { finding: TicketFinding; note: string; check?: 'brief' | 'quality' | 'cut' }
export function findingKey(finding: TicketFinding) {
  const identity = typeof finding === 'string' ? finding : [finding.path, finding.startLine, finding.endLine, finding.check === 'cut' ? finding.cut : finding.issue, finding.check === 'cut' ? finding.safety : finding.fix].join('\n');
  return createHash('sha256').update(identity.toLowerCase().replace(/\s+/gu, ' ').trim()).digest('hex');
}

// Reviewers can cite the same requirement as a brief miss or a rule violation.
function sameRequirement(a: Exclude<TicketFinding,string>, b: Exclude<TicketFinding,string>) {
  const references = (f: typeof a) => [f.rule, f.requirement].filter((v): v is string => Boolean(v))
    .flatMap(v => v.toLowerCase().replace(/[`"'“”]/g,'').split(/\.\s+/).map(sentence => sentence.replace(/[^a-z0-9_*.-]+/g,' ').replace(/[. ]+$/,'').trim()));
  for (const first of references(a)) for (const second of references(b)) {
    if (first === second && first.length) return true;
    // A named identifier or file pattern in a cited rule survives small wording changes.
    const tokens = (text:string) => new Set(text.split(' '));
    const left=tokens(first), right=tokens(second);
    const shared=[...left].filter(word=>right.has(word));
    if (shared.some(word=>/[a-z0-9][._-][a-z0-9]/.test(word)) &&
        shared.length >= 3 && shared.length >= Math.min(left.size,right.size)*0.6) return true;
  }
  return false;
}

export function nextRound(prior: RoundHistory, proposed: JudgedFinding[]) {
  const history = { ...prior, repeats: { ...prior.repeats } };
  const revise: string[] = [];
  const repeatedRequests: string[] = [];
  const held: string[] = [];
  const destinations = new Map<string, string[]>();
  let defects = 0;
  for (const { finding, note, check } of proposed) {
    const cut = check ? check === 'cut' : typeof finding !== 'string' && finding.check === 'cut';
    let key = findingKey(finding);
    if (typeof finding !== 'string' && !history.repeats[key]) {
      const match = Object.entries(prior.repeats).find(([, entry]) => {
        const first = entry.first;
        if (typeof first === 'string' || first.path !== finding.path) return false;
        const sameLines = first.startLine !== undefined && first.endLine !== undefined &&
          finding.startLine !== undefined && finding.endLine !== undefined &&
          first.startLine <= finding.endLine && first.endLine >= finding.startLine;
        if (sameLines && sameRequirement(first,finding)) return true;
        if (first.check === 'cut' || finding.check === 'cut') return first.check === 'cut' && finding.check === 'cut' && first.cut === finding.cut && first.safety === finding.safety;
        const overlap = first.startLine <= finding.endLine && first.endLine >= finding.startLine;
        return first.fix.trim().toLowerCase() === finding.fix.trim().toLowerCase() && (overlap || first.issue === finding.issue);
      });
      if (match) key = match[0];
    }
    const destination = destinations.get(key);
    if (destination) { destination.push(note); continue; }
    destinations.set(key, held);
    const earlier = history.repeats[key];
    const count = earlier?.count ?? 0;
    if (earlier && typeof finding !== 'string' && finding.path) {
      repeatedRequests.push(finding.path + '\nFirst reviewer request: ' + earlier.note + '\nCurrent reviewer request: ' + note);
    }
    if (count >= 2 && !(typeof finding !== 'string' && finding.path)) { held.push(note + ' (already sent back twice; first report: ' + earlier!.note + ')'); continue; }
    if (cut && history.cutsOnly >= 2) { held.push(note + ' (two cut-only rounds already sent back)'); continue; }
    destinations.set(key, revise);
    if (!cut) defects++;
    history.repeats[key] = { ...(earlier ?? { first: finding, note }), count: count + 1 };
    revise.push(note);
  }
  history.cutsOnly = revise.length && !defects ? history.cutsOnly + 1 : 0;
  if (defects) {
    history.stalled = history.lowest === undefined || defects < history.lowest ? 0 : history.stalled + 1;
    history.lowest = Math.min(history.lowest ?? defects, defects);
  }
  const pause = defects && history.stalled >= 2 ? 'Defects did not reach a new low for two rounds. Review the open findings.' : undefined;
  return { history, revise, held, pause, repeatedRequests };
}
