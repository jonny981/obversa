import { execFileSync } from 'node:child_process';
import { format } from 'node:util';

export interface TestEvidenceLayout {
  /** Decide which repository-relative files are eligible for independent tests. */
  allows(file: string): boolean;
  /** Identify a package's repository-relative directory for ambiguous suffixes. */
  packageRoot?(file: string): string | undefined;
}

export function isEvidencePath(file: unknown): file is string {
  return typeof file === 'string' && !/^[a-z]:|[\\\x00-\x1f\x7f]/i.test(file) &&
    file.split('/').every(part => part && part !== '.' && part !== '..');
}

export function isReportedCase(file: unknown, cases: unknown, layout: TestEvidenceLayout): file is string {
  return isEvidencePath(file) && layout.allows(file) && Array.isArray(cases) && cases.length > 0 &&
    cases.every(name => typeof name === 'string' && name.trim().length > 0);
}

/** Resolve names against tracked ordinary blobs in the exact supplied Git tree. */
export function resolveTestPaths(cwd: string, tree: string, layout: TestEvidenceLayout) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree)) throw new TypeError('Test evidence needs a full Git tree ID.');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const git = (...args: string[]) => execFileSync('git', ['--no-replace-objects', '-C', cwd, ...args], {
    env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  if (git('cat-file', '-t', tree).trim() !== 'tree') throw new TypeError('Test evidence needs a Git tree.');
  const tracked = new Map<string, boolean>();
  for (const entry of git('ls-tree', '-rz', tree).split('\0').filter(Boolean)) {
    const split = entry.indexOf('\t');
    const file = entry.slice(split + 1);
    tracked.set(file, /^100(?:644|755) blob /.test(entry.slice(0, split)) &&
      isEvidencePath(file) && layout.allows(file));
  }
  const eligible = [...tracked].filter(([, allowed]) => allowed).map(([file]) => file);
  return (file: string, hint = ''): string | undefined => {
    if (!isEvidencePath(file)) return undefined;
    if (tracked.has(file)) return tracked.get(file) ? file : undefined;
    const matches = eligible.filter(path => path.endsWith('/' + file));
    if (matches.length < 2) return matches[0];
    const hints = hint.split(/[^\w@./-]+/);
    const named = matches.filter(path => hints.includes(path));
    if (named.length) return named.length === 1 ? named[0] : undefined;
    const scoped = matches.filter(path => {
      const root = layout.packageRoot?.(path);
      return root && hints.some(value => value === root || value.startsWith(root + '/'));
    });
    return scoped.length === 1 ? scoped[0] : undefined;
  };
}

/** Expand single substitutions in literal Vitest tables. Leave other declarations for the runner. */
export function concreteCases(source: string, title: string): string[] {
  if (!/%[sj]/.test(title) || /\$[\w.]/.test(title)) return [title];
  const declaration = /\b(?:it|test)\.each\s*\(\s*(\[[^;()]*?\])\s*(?:as\s+const\s*)?\)\s*\(\s*(['"])([^'"\n]*)\2/g;
  const matches = [...source.matchAll(declaration)].filter(match => match[3] === title);
  if (matches.length !== 1 || (title.match(/%/g) ?? []).length !== 1) return [title];
  const undefinedLiteral = '__obversa_undefined_literal__';
  const table = matches[0]![1]!;
  if (table.includes(undefinedLiteral)) return [title];
  const tokenPattern = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|\b[A-Za-z_$][\w$]*\b|,\s*(?=[}\]])/g;
  const json = table.replace(tokenPattern, (token, offset: number) => {
    if (token.startsWith("'") && !token.includes('\\')) return JSON.stringify(token.slice(1, -1));
    if (token.startsWith(',')) return '';
    if (token === 'undefined') return JSON.stringify(undefinedLiteral);
    if (/^[A-Za-z_$]/.test(token) && /^\s*:/.test(table.slice(offset + token.length))) return JSON.stringify(token);
    return token;
  });
  try {
    const rows: unknown[] = JSON.parse(json, (_key, value) => value === undefinedLiteral ? undefined : value);
    return rows.length ? Array.from(rows, row => format(title, Array.isArray(row) ? row[0] : row)) : [title];
  } catch {
    return [title];
  }
}
