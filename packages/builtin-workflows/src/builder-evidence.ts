import { isEvidencePath, isReportedCase, type TestEvidenceLayout } from './test-evidence-paths.js';

export interface NamedTestEvidence {
  file: string;
  cases: string[];
}

export type BuilderEvidenceRow = { id: string } & (
  | { tests: NamedTestEvidence[] }
  | { existing: { file: string; quote: string } }
  | { manual: string }
  | { open: string }
);

const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

function rowError(row: Record<string, unknown>, layout: TestEvidenceLayout): string | undefined {
  const fields = Object.keys(row).filter(key => key !== 'id');
  const field = fields[0]!;
  if (fields.length !== 1 || !['tests', 'existing', 'manual', 'open'].includes(field)) {
    return 'Expected exactly one of tests, existing, manual, open; received ' + (fields.join(', ') || 'no evidence field') + '.';
  }
  if (field === 'tests') {
    if (!Array.isArray(row.tests) || !row.tests.length) return 'tests must be a nonempty array of eligible test files and case titles.';
    const bad = row.tests.findIndex(test => !object(test) || Object.keys(test).length !== 2 ||
      !isReportedCase(test.file, test.cases, layout));
    return bad < 0 ? undefined : 'tests[' + bad + '] needs an eligible repository-relative test file and a nonempty list of exact case titles.';
  }
  if (field === 'existing') {
    if (!object(row.existing)) return 'existing needs a file and a quote.';
    if (!isEvidencePath(row.existing.file) || !text(row.existing.quote)) {
      return 'existing needs a repository-relative file path and a nonempty exact quote.';
    }
    return undefined;
  }
  return text(row[field]) ? undefined : field + ' must be a nonempty explanation.';
}

export function builderEvidence(report: string, obligations: readonly { id: string }[], layout: TestEvidenceLayout) {
  const ids = obligations.map(item => item.id).filter(id => !id.startsWith('check:'));
  const sections = [...report.matchAll(/^```requirement-evidence[^\S\n]*\r?\n([\s\S]*?)^```[^\S\n]*$/gm)];
  let entries: unknown;
  if (sections.length === 1) {
    try { entries = JSON.parse(sections[0]![1]!); } catch { /* Report the invalid section for each required row. */ }
  }
  const rows: BuilderEvidenceRow[] = [];
  const problems: { id: string; reason: string }[] = [];
  for (const id of ids) {
    if (!Array.isArray(entries)) {
      problems.push({ id, reason: 'Return exactly one requirement-evidence JSON array with a row for ' + id + '.' });
      continue;
    }
    const group = entries.filter(row => object(row) && row.id === id);
    if (group.length !== 1) {
      problems.push({ id, reason: 'Expected one row for ' + id + '; received ' + group.length + '.' });
      continue;
    }
    const reason = rowError(group[0], layout);
    if (reason) problems.push({ id, reason: id + ' · ' + reason });
    else rows.push(group[0] as BuilderEvidenceRow);
  }
  const extras = Array.isArray(entries) ? entries.filter(row => !object(row) || !ids.includes(String(row.id))) : [];
  if (ids.length && extras.length) {
    const reason = 'Remove unrecognized requirement rows: ' + extras.map(row => object(row) && text(row.id) ? row.id : '(missing ID)').join(', ') + '.';
    if (problems.length) problems[0]!.reason += ' ' + reason;
    else problems.push({ id: ids[0]!, reason });
  }
  const criterion = /^AC-(\d+)$/;
  const ruleIds = ids.filter(id => !criterion.test(id));
  const lastAC = Math.max(0, ...ids.map(id => Number(criterion.exec(id)?.[1] ?? 0)));
  const numberFor = (id: string) => criterion.test(id) ? Number(id.slice(3)) : lastAC + ruleIds.indexOf(id) + 1;
  const tests = rows.flatMap((row): object[] => {
    const criterion = numberFor(row.id);
    if ('tests' in row) return row.tests.map(({ file, cases }) => ({ criterion, file, cases }));
    if ('manual' in row) return [{ criterion, manual: row.manual }];
    if ('open' in row) return [{ criterion, manual: 'Missing proof: ' + row.open }];
    return [];
  });
  return { ids, rows, problems, numberFor, count: lastAC + ruleIds.length,
    testReport: tests.length ? '```criterion-tests\n' + JSON.stringify(tests) + '\n```' : '' };
}
