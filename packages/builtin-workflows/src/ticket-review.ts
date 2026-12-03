interface Location {
  requirement?: string;
  proof?: string;
  rule?: string;
  path: string;
  startLine: number;
  endLine: number;
}
interface Issue extends Location {
  check: 'brief' | 'quality';
  issue: string;
  evidence: string;
  fix: string;
}
interface Cut extends Partial<Location> {
  check: 'cut';
  cut: string;
  benefit?: string;
  linesRemoved: number;
  safety: string;
  confidence: 'low' | 'medium' | 'high';
  unused: boolean;
  searches?: (string | Record<string, unknown>)[];
}
export const reviewChecks = { spec: 'brief', standards: 'quality', simplify: 'cut' } as const;
export type ReviewName = keyof typeof reviewChecks;
export type TicketFinding = string | Issue | Cut;
export interface ReviewSummary {
  highConfidenceLines: number;
  wins: string[];
  defer: string[];
  keep: string[];
}
export interface TicketReview {
  findings: TicketFinding[];
  summary?: ReviewSummary;
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function lines(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(text);
}

function searchNote(value: unknown): string {
  if (text(value)) return value;
  if (value && typeof value === 'object') {
    const detail = value as Record<string, unknown>;
    const query = detail.command ?? detail.search;
    const scope = detail.scope ?? detail.where;
    if (text(query) && text(detail.result) && (scope === undefined || text(scope))) {
      return [query, scope, detail.result].filter(text).join(' — ');
    }
  }
  throw new Error('Each search needs its query and result');
}

const priority = { brief: 0, quality: 1, cut: 2 };
export function readTicketReview(response: string, kind: 'delivery' | 'correctness' | 'findings' | ReviewName): TicketReview {
  const report = JSON.parse(response);
  if (!Array.isArray(report?.findings)) throw new Error('Reviewer must return a findings array');
  if (kind === 'correctness') {
    if (!lines(report.findings)) throw new Error('Correctness findings must be nonempty strings');
    return { findings: report.findings };
  }
  const findings = report.findings as (Issue | Cut)[];
  let total = 0;
  for (const finding of findings) {
    if (kind !== 'delivery' && kind !== 'findings' && finding && typeof finding === 'object' && !Object.hasOwn(finding, 'check')) {
      Object.assign(finding, { check: reviewChecks[kind] });
    }
    if (!finding || !Object.hasOwn(priority, finding.check)) throw new Error('Each finding needs its review check');
    const { path, startLine, endLine } = finding;
    if (path !== undefined && (!text(path) || path.startsWith('/') || path.split('/').includes('..'))) throw new Error('Each finding must use a repository path');
    const suggestion = finding.check === 'cut' && startLine === undefined && endLine === undefined;
    if (!suggestion && (!path || startLine === undefined || endLine === undefined || !Number.isSafeInteger(startLine) ||
        startLine < 1 || !Number.isSafeInteger(endLine) || endLine < startLine)) {
      throw new Error('Each located finding needs a repository path and a valid line range');
    }
    if (kind !== 'delivery' && kind !== 'findings' && finding.check !== reviewChecks[kind]) {
      throw new Error(kind + ' reviewer must return only ' + reviewChecks[kind] + ' findings');
    }
    if (finding.check === 'cut') {
      if (!text(finding.cut) || !text(finding.safety) || !['high', 'medium', 'low'].includes(finding.confidence)
          || !Number.isSafeInteger(finding.linesRemoved) || typeof finding.unused !== 'boolean') {
        throw new Error('A proposed cut needs the change, safety evidence, confidence, estimated lines and unused flag');
      }
      if (Array.isArray(finding.searches)) finding.searches.forEach(searchNote);
      if ((finding.searches !== undefined && !Array.isArray(finding.searches)) || (finding.unused && !finding.searches?.length)) {
        throw new Error('A claim of unused or redundant work must name the searches supporting it');
      }
      if (finding.confidence === 'high') total += finding.linesRemoved;
    } else if (!text(finding.issue) || !text(finding.evidence) || !text(finding.fix)) {
      throw new Error('Brief and quality findings must name the issue, evidence and fix');
    }
  }
  if (kind === 'spec' || kind === 'standards' || kind === 'findings') return { findings };
  const { highConfidenceLines, wins, defer } = report;
  const keep = text(report.keep) ? report.keep.split(/\r?\n/u).filter(text) : report.keep;
  if (highConfidenceLines !== total || !lines(wins) || wins.length > 5 || !lines(defer) ||
      !lines(keep) || keep.length < 1 || keep.length > 3) {
    throw new Error('Review summary needs the high-confidence line total, up to five wins, deferred items and one to three things to keep');
  }
  return { findings: findings.sort((a, b) => priority[a.check] - priority[b.check]), summary: { highConfidenceLines, wins, defer, keep } };
}

export function describeFinding(finding: TicketFinding): string {
  if (typeof finding === 'string') return finding;
  const where = finding.startLine === undefined ? finding.path : finding.path + ':' + finding.startLine + '–' + finding.endLine;
  if (finding.check !== 'cut') return [finding.issue, where, finding.requirement, finding.rule, finding.evidence, finding.proof, finding.fix].filter(text).join(' — ');
  return [finding.cut, where, finding.linesRemoved + ' net lines removed', finding.benefit, finding.rule, finding.safety, finding.confidence + ' confidence', ...(finding.searches ?? []).map(searchNote)].filter(Boolean).join(' — ');
}

export function describeReport(summary: ReviewSummary | undefined): string {
  if (!summary) return '';
  return [
    'Estimated lines saved by high-confidence cuts: ' + summary.highConfidenceLines,
    ...summary.wins.map((item) => 'Win: ' + item),
    ...summary.defer.map((item) => 'Defer: ' + item),
    ...summary.keep.map((item) => 'Keep: ' + item),
  ].join('\n');
}

export interface ReviewItem {
  sources: string[];
  check: 'brief' | 'quality' | 'cut';
  title: string;
  path: string | null;
  startLine: number | null;
  endLine: number | null;
  issue: string;
  evidence: string;
  fix: string;
  contradicts: string[];
}

export function singletonItem(finding: TicketFinding, id: string): ReviewItem {
  const cut = typeof finding !== 'string' && finding.check === 'cut';
  const issue = typeof finding === 'string' ? finding : cut ? finding.cut : finding.issue;
  return {
    sources: [id], check: typeof finding === 'string' ? 'quality' : finding.check, title: issue, issue,
    path: typeof finding === 'string' ? null : finding.path ?? null,
    startLine: typeof finding === 'string' ? null : finding.startLine ?? null,
    endLine: typeof finding === 'string' ? null : finding.endLine ?? null,
    evidence: describeFinding(finding), fix: typeof finding === 'string' ? finding : cut ? finding.cut : finding.fix, contradicts: [],
  };
}

export function readReviewItems(value: unknown, ids: readonly string[]): ReviewItem[] {
  const items: unknown = value && typeof value === 'object' && 'items' in value ? value.items : undefined;
  if (!Array.isArray(items)) throw new Error('Synthesis must return an items array');
  const seen = new Set<string>();
  for (const item of items) {
    if (!item || !Object.hasOwn(priority, item.check) || ![item.title, item.issue, item.evidence, item.fix, item.path].every(text) ||
        !Number.isSafeInteger(item.startLine) || item.startLine < 1 || !Number.isSafeInteger(item.endLine) || item.endLine < item.startLine ||
        !lines(item.sources) || !item.sources.length || !lines(item.contradicts)) throw new Error('Invalid review item');
    for (const id of item.sources) {
      if (!ids.includes(id) || seen.has(id)) throw new Error('Unknown or repeated source ' + id);
      seen.add(id);
    }
    if (item.contradicts.some((id: string) => !ids.includes(id) || item.sources.includes(id))) throw new Error('Invalid contradiction source');
  }
  if (seen.size !== ids.length) throw new Error('Missing review sources: ' + ids.filter(id => !seen.has(id)).join(', '));
  return (items as ReviewItem[]).sort((a, b) => priority[a.check] - priority[b.check]);
}
