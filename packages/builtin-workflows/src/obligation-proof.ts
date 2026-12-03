import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { workspaceTree, type JobContext } from '@obversa/runtime';
import type { ObligationProofPart, ObligationReview } from './obligation-review.js';

export type { ObligationProofPart } from './obligation-review.js';
type Search = { path: string; literal: string };
export interface ProofObligation {
  id: string;
  text: string;
  parts: readonly ObligationProofPart[];
}
type Citation =
  | { kind: 'source'; path: string; quote: string }
  | { kind: 'report'; quote: string }
  | { kind: 'absence' }
  | { kind: 'test'; file: string; cases: readonly string[] };
export type ProofInspection =
  | { id: string; verdict: 'met'; parts: Readonly<Record<string, Citation>> }
  | {
      id: string;
      verdict: 'not_met';
      part: string;
      reason: string;
      source?: { path: string; quote: string };
      before?: { path: string; quote: string };
    }
  | { id: string; verdict: 'unverified'; reason: string };
type Assessment = Parameters<ObligationReview['assess']>[0];
export interface ObligationProofOptions {
  doneList(
    input: Parameters<ObligationReview['doneList']>[0],
    ctx: JobContext,
  ): Promise<readonly ProofObligation[]>;
  inspect(input: Assessment, ctx: JobContext): Promise<readonly ProofInspection[]>;
  /** The project selects the runner and allowed test files. Return one receipt per executed case. */
  runTests?(
    request: { tree: string; file: string; cases: readonly string[] },
    ctx: JobContext,
  ): Promise<{
    tree: string;
    file: string;
    cases: readonly { title: string; status: 'pass' | 'fail'; output: string }[];
  }>;
  expectedCriteria?: number;
  checkBuilderReport?: ObligationReview['checkBuilderReport'];
  reportCorrectionPrompt?: string;
}

const exec = promisify(execFile);
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const path = (value: unknown): value is string =>
  text(value) &&
  !/[\\\x00-\x1f]/.test(value) &&
  value.split('/').every((part) => part && part !== '.' && part !== '..');
const search = (value: Search) => value && path(value.path) && text(value.literal);
const scopes = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every(path);
const inside = (file: string, paths: readonly string[]) =>
  path(file) && paths.some((scope) => file === scope || file.startsWith(scope + '/'));

function validate(
  parts: readonly ObligationProofPart[] | undefined,
  id: string,
): asserts parts is readonly ObligationProofPart[] {
  if (
    !Array.isArray(parts) ||
    !parts.length ||
    new Set(parts.map((p) => p?.id)).size !== parts.length ||
    parts.some(
      (p) =>
        !p ||
        !text(p.id) ||
        Object.hasOwn(Object.prototype, p.id) ||
        !text(p.description) ||
        (p.when !== undefined && !search(p.when)) ||
        (p.names !== undefined && (!Array.isArray(p.names) || !p.names.every(text))) ||
        !['source', 'report', 'test', 'absence'].includes(p.kind) ||
        ((p.kind === 'source' || p.kind === 'test') && !scopes(p.paths)) ||
        (p.kind === 'absence' && !search(p)),
    )
  ) {
    throw Error(
      'Invalid frozen proof parts for ' +
        id +
        '. Provide distinct part IDs, descriptions and repository-relative scopes.',
    );
  }
}

async function verifyTree(ctx: JobContext, tree: string) {
  if (
    !oid.test(tree) ||
    tree !==
      (await workspaceTree({
        cwd: ctx.workspace.dir,
        signal: ctx.signal,
        excludePaths: [...(ctx.fingerprintExcludePaths ?? [])],
      }))
  )
    throw Error('Obligation review requires the exact checked workspace tree.');
}

function readTree(ctx: JobContext) {
  const git = async (...args: string[]) =>
    (
      await exec('git', ['--no-replace-objects', '--literal-pathspecs', ...args], {
        cwd: ctx.workspace.dir,
        signal: ctx.signal,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
      })
    ).stdout;
  const cache = new Map<string, Promise<{ type: string; object: string } | undefined>>();
  function entry(tree: string, file: string) {
    if (!oid.test(tree) || !path(file)) return;
    const key = tree + ':' + file;
    if (!cache.has(key))
      cache.set(
        key,
        git('ls-tree', '-z', tree, '--', file).then((value) => {
          const match = /^(100644|100755|040000) (?:blob|tree) ([a-f0-9]+)\t/.exec(value);
          return match
            ? { type: match[1] === '040000' ? 'directory' : 'file', object: match[2]! }
            : undefined;
        }),
      );
    return cache.get(key);
  }
  return {
    entry,
    async quote(tree: string, file: string, quote: string) {
      const checked = await entry(tree, file);
      return (
        text(quote) &&
        checked?.type === 'file' &&
        (await git('cat-file', 'blob', checked.object)).includes(quote)
      );
    },
    async contains(tree: string, scope: Search) {
      const checked = await entry(tree, scope.path);
      if (!checked) return undefined;
      if (checked.type === 'file')
        return (await git('cat-file', 'blob', checked.object)).includes(scope.literal);
      try {
        await git('grep', '-q', '-F', '-e', scope.literal, tree, '--', scope.path);
        return true;
      } catch (error) {
        if (!ctx.signal.aborted && (error as { code?: number }).code === 1) return false;
        throw error;
      }
    },
  };
}

// Object field order and the order of cases in a test run do not change the underlying evidence.
function citationKey(citation: Citation | undefined): string | undefined {
  switch (citation?.kind) {
    case 'source':
      return JSON.stringify(['source', citation.path, citation.quote]);
    case 'report':
      return JSON.stringify(['report', citation.quote]);
    case 'test':
      return Array.isArray(citation.cases)
        ? JSON.stringify(['test', citation.file, [...new Set(citation.cases)].sort()])
        : undefined;
    default:
      return undefined;
  }
}

function hasName(value: string, name: string) {
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?<![\\p{L}\\p{N}_])' + literal + '(?![\\p{L}\\p{N}_])', 'iu').test(value);
}

/** Verify the reader's citations independently before returning a finite ticket review result. */
export function obligationProofReview(options: ObligationProofOptions): ObligationReview {
  return {
    ...(options.expectedCriteria !== undefined && { expectedCriteria: options.expectedCriteria }),
    ...(options.checkBuilderReport && { checkBuilderReport: options.checkBuilderReport }),
    ...(options.reportCorrectionPrompt && { reportCorrectionPrompt: options.reportCorrectionPrompt }),
    async doneList(input, ctx) {
      const list = await options.doneList(input, ctx);
      for (const item of list) validate(item.parts, item.id);
      return list;
    },
    async assess(input, ctx) {
      await verifyTree(ctx, input.tree);
      const obligations = input.obligations.filter((o) => !o.id.startsWith('check:'));
      for (const o of obligations) validate(o.parts, o.id);
      const rows = await options.inspect({ ...input, obligations }, ctx);
      await verifyTree(ctx, input.tree);
      const git = readTree(ctx);
      const evidence: Record<string, string[]> = Object.create(null);
      const examined: string[] = [];
      const missingEvidence: { id: string; evidence: string }[] = [];
      const defects: { id: string; evidence: string }[] = [];
      const notes: string[] = [];
      for (const o of obligations) {
        const matches = rows.filter((row) => row?.id === o.id);
        const verdict = matches.length === 1 ? matches[0] : undefined;
        const receipts: string[] = [],
          missing: string[] = [],
          unread: string[] = [];
        const used = new Set<string>();
        if (verdict?.verdict !== 'met' && verdict?.verdict !== 'not_met') {
          unread.push(
            verdict?.verdict === 'unverified' && text(verdict.reason)
              ? verdict.reason
              : 'The reader must provide one valid verdict for this obligation.',
          );
        } else if (verdict.verdict === 'not_met') {
          const part = o.parts!.find((p) => p.id === verdict.part);
          const current = verdict.source;
          if (
            part?.kind === 'report' &&
            (!part.when || (await git.contains(input.tree, part.when)) === true)
          ) {
            const absent = part.names?.filter((name) => !hasName(input.builderReport, name)) ?? [];
            if (absent.length) missing.push(part.id + ': report omits ' + absent.join(', '));
          }
          if (
            part?.kind === 'absence' &&
            (!part.when || (await git.contains(input.tree, part.when)) === true) &&
            (await git.contains(input.tree, part)) === true
          )
            missing.push(part.id + ': found ' + JSON.stringify(part.literal) + ' in ' + part.path);
          if (
            part?.kind === 'source' &&
            current &&
            inside(current.path, part.paths) &&
            (await git.quote(input.tree, current.path, current.quote)) &&
            text(verdict.reason) &&
            (!part.when || (await git.contains(input.tree, part.when)) === true)
          ) {
            const previous = verdict.before;
            const isRegression = input.phase === 'repair' && !Object.hasOwn(input.open, o.id);
            const priorProof =
              previous &&
              input.evidence[o.id]?.some((raw) => {
                try {
                  const saved = JSON.parse(raw);
                  return (
                    saved.tree === input.firstTree &&
                    saved.part === part.id &&
                    saved.citation?.kind === 'source' &&
                    saved.citation.path === previous.path &&
                    saved.citation.quote === previous.quote
                  );
                } catch {
                  return false;
                }
              });
            if (
              !isRegression ||
              (previous &&
                priorProof &&
                (await git.quote(input.firstTree, previous.path, previous.quote)) &&
                !(await git.quote(input.tree, previous.path, previous.quote)))
            ) {
              defects.push({
                id: o.id,
                evidence: verdict.reason + '\n' + current.path + ': ' + current.quote,
              });
              examined.push(o.id);
              continue;
            }
            notes.push(o.id + ': ' + verdict.reason);
          }
          if (!missing.length)
            unread.push('The claimed defect needs checked evidence for its frozen part.');
        } else {
          for (const part of o.parts!) {
            const citation = verdict.parts?.[part.id];
            const unresolved = () => unread.push(part.id + ': ' + part.description);
            if (part.when) {
              const applies = await git.contains(input.tree, part.when);
              if (applies === false) {
                receipts.push(JSON.stringify({ part: part.id, tree: input.tree, absent: part.when }));
                continue;
              }
              if (applies === undefined) {
                unresolved();
                continue;
              }
            }
            if (part.kind === 'report') {
              const absent = part.names?.filter((name) => !hasName(input.builderReport, name)) ?? [];
              if (absent.length) {
                missing.push(part.id + ': report omits ' + absent.join(', '));
                continue;
              }
            }
            if (part.kind === 'absence') {
              const found = await git.contains(input.tree, part);
              if (found === true) {
                missing.push(part.id + ': found ' + JSON.stringify(part.literal) + ' in ' + part.path);
                continue;
              }
              if (found === false) {
                receipts.push(
                  JSON.stringify({
                    part: part.id,
                    tree: input.tree,
                    absent: { path: part.path, literal: part.literal },
                  }),
                );
                continue;
              }
              unresolved();
              continue;
            }
            const key = citationKey(citation);
            if (!key || used.has(key)) {
              unresolved();
              continue;
            }
            let proof: string | undefined;
            if (
              part.kind === 'source' &&
              citation?.kind === 'source' &&
              inside(citation.path, part.paths) &&
              (await git.quote(input.tree, citation.path, citation.quote))
            ) {
              proof = citation.quote;
            } else if (
              part.kind === 'report' &&
              citation?.kind === 'report' &&
              text(citation.quote) &&
              input.builderReport.includes(citation.quote) &&
              !/\b(?:did not|failed to) (?:list|enumerate|provide|include)|\b(?:inventory|listing) (?:was |is )?(?:missing|omitted)\b/i.test(
                citation.quote,
              )
            ) {
              proof = citation.quote;
            } else if (
              part.kind === 'test' &&
              citation?.kind === 'test' &&
              options.runTests &&
              inside(citation.file, part.paths) &&
              (await git.entry(input.tree, citation.file))?.type === 'file' &&
              Array.isArray(citation.cases) &&
              citation.cases.length &&
              citation.cases.every(text)
            ) {
              const result = await options.runTests(
                { tree: input.tree, file: citation.file, cases: citation.cases },
                ctx,
              );
              await verifyTree(ctx, input.tree);
              if (
                result.tree === input.tree &&
                result.file === citation.file &&
                Array.isArray(result.cases)
              ) {
                const cases = result.cases.filter((r) => citation.cases.includes(r.title));
                const failed = cases.filter((r) => r.status === 'fail' && text(r.output));
                if (failed.length) {
                  missing.push(
                    part.id + ': ' + failed.map((r) => r.title + ' — ' + r.output).join('\n'),
                  );
                  continue;
                }
                if (
                  citation.cases.every((title) => cases.some((r) => r.title === title)) &&
                  cases.every((r) => r.status === 'pass' && text(r.output))
                ) {
                  proof = cases.map((r) => r.title + ' — ' + r.output).join('\n');
                }
              }
            }
            if (proof && part.names?.every((name) => hasName(proof!, name)) !== false) {
              used.add(key);
              receipts.push(JSON.stringify({ part: part.id, tree: input.tree, citation, proof }));
            } else unresolved();
          }
        }
        if (missing.length || unread.length) {
          missingEvidence.push({ id: o.id, evidence: [...missing, ...unread].join('\n') });
          if (missing.length) examined.push(o.id);
        } else {
          examined.push(o.id);
          evidence[o.id] = receipts;
        }
      }
      await verifyTree(ctx, input.tree);
      return { examined, evidence, missingEvidence, defects, notes };
    },
  };
}
