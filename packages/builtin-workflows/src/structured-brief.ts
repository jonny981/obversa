export interface BriefQuestion {
  id: string;
  text: string;
  settled?: boolean;
  recommendation?: string;
  reason?: string;
  forWhom?: string;
  answer?: string;
  proposedAnswer?: string;
  references?: string[];
}

interface BriefStatement { text: string; references?: string[] }
export interface BriefReference { id: string; title: string; text: string }
export interface StructuredBriefSources {
  background?: BriefReference;
  references?: readonly BriefReference[];
}
export interface StructuredBrief {
  outcome: string;
  outcomeReferences?: string[];
  criteria: (BriefStatement & { evidence?: string })[];
  decisions: BriefStatement[];
  outOfScope: BriefStatement[];
  risks: BriefStatement[];
  references: Pick<BriefReference, 'id' | 'title'>[];
  background?: Pick<BriefReference, 'id' | 'title'>;
}

export interface QuestionDecision { text: string; answer?: string; dismissed?: string }

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('The proposal needs named sections.');
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw Error('The proposal has a missing text field.');
  return value;
}
function optional(value: unknown) { return value === undefined ? undefined : text(value); }
function list<T>(value: unknown, read: (entry: unknown) => T): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw Error('The proposal sections must contain lists.');
  return value.map(read);
}

export function readStructuredBrief(raw: string, sources: StructuredBriefSources, choices: Readonly<Record<string, QuestionDecision>> = {}) {
  const source = object(JSON.parse(raw));
  const references = (sources.references ?? []).map(({ id, title }) => ({ id, title }));
  function statement(row: Record<string, unknown>) {
    const ids = list(row.references, text);
    if (ids.some(id => !references.some(reference => reference.id === id))) throw Error('The proposal names an unavailable reference.');
    return { text: text(row.text), ...(ids.length && { references: ids }) };
  }
  const seen = new Set<string>();
  const questions = list(source.questions, entry => {
    const row = object(entry);
    const id = text(row.id);
    if (!/^[a-z\d][a-z\d_-]{0,63}$/i.test(id) || seen.has(id)) throw Error('Each proposal question needs a unique ID.');
    seen.add(id);
    const fields = statement(row);
    const saved = Object.hasOwn(choices, id) ? choices[id] : undefined;
    const choice = saved?.text === fields.text ? saved : undefined;
    const proposed = optional(row.proposedAnswer ?? row.answer);
    return {
      id, ...fields, settled: choice?.answer !== undefined, answer: choice?.answer,
      recommendation: optional(row.recommendation), reason: optional(row.reason), forWhom: optional(row.forWhom),
      proposedAnswer: proposed !== choice?.dismissed && !choice?.answer ? proposed : undefined,
    };
  });
  const { background } = sources;
  const outcome = statement({ text: source.outcome, references: source.outcomeReferences });
  const statementEntry = (entry: unknown) => statement(typeof entry === 'string' ? { text: entry } : object(entry));
  const brief: StructuredBrief = {
    outcome: outcome.text, outcomeReferences: outcome.references,
    criteria: list(source.criteria, entry => {
      const row = object(entry);
      return { ...statement(row), evidence: optional(row.evidence) };
    }),
    decisions: list(source.decisions, statementEntry),
    outOfScope: list(source.outOfScope, statementEntry),
    risks: list(source.risks, statementEntry),
    references,
    ...(background && { background: { id: background.id, title: background.title } }),
  };
  return { brief, questions };
}

export function acceptedBrief(brief: StructuredBrief, questions: readonly BriefQuestion[]): string {
  const references = (ids?: string[]) => (ids ?? []).map(id => ' [' + id + ']').join('');
  const section = (heading: string, lines: string[]) => lines.length ? ['## ' + heading, '', ...lines, ''] : [];
  return [
    ...section('Outcome', [brief.outcome + references(brief.outcomeReferences)]),
    ...section('Questions', questions.map(question => '- ' + question.text + references(question.references) +
      (question.settled ? '\n  - Settled answer: ' + question.answer : '\n  - Open' +
        (question.recommendation ? '\n  - Recommendation: ' + question.recommendation : '')))),
    ...section('Acceptance criteria', brief.criteria.map((row, i) => (i + 1) + '. ' + row.text + references(row.references) +
      (row.evidence ? '\n   - Evidence: ' + row.evidence : ''))),
    ...section('Decisions already taken', brief.decisions.map(row => '- ' + row.text + references(row.references))),
    ...section('Not in this issue', brief.outOfScope.map(row => '- ' + row.text + references(row.references))),
    ...section('Risks or unknowns', brief.risks.map(row => '- ' + row.text + references(row.references))),
    ...section('References', brief.references.map(row => '- [' + row.id + '] ' + row.title)),
  ].join('\n');
}
