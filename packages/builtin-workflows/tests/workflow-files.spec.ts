import { existsSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';

import { loadPrompt, loadQuestion, renderPrompt } from '../src/workflow-files.js';

const dirs: string[] = [];
function file(name: string, content: string) {
  const dir = mkdtempSync(join(tmpdir(), 'workflow-files-'));
  dirs.push(dir);
  writeFileSync(join(dir, name), content);
  return pathToFileURL(join(dir, 'workflow.mjs'));
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('renders each placeholder once and retains the loaded text after an edit', () => {
  const url = file('write.md', 'Read {{ brief }} for {{reader}}.');
  const snapshot = loadPrompt(url, 'write.md', { brief: '{{reader}}', reader: 'Sam' });
  expect(snapshot.text).toBe('Read {{reader}} for Sam.');
  writeFileSync(new URL('write.md', url), 'New prompt');
  expect(snapshot.sha256).not.toBe(loadPrompt(url, 'write.md', {}).sha256);
  const saved = JSON.parse(JSON.stringify(snapshot));
  expect(renderPrompt(saved, { brief: 'the feedback', reader: 'Bo' })).toBe('Read the feedback for Bo.');
});

it('names the path and line of missing prompt inputs', () => {
  const url = file('write.md', '# Write\n\nRead {{brief}}.');
  expect(() => loadPrompt(url.href, 'write.md', {})).toThrow(/write\.md:3.*brief/);
});

const quality = {
  type: 'noul', instructions: 'Does normal use produce the wrong result?',
  criteria: { true: 'The result is wrong.', false: 'The result is correct.' }, bar: 0.7,
};

it('retains the question, both criteria and the probability bar for each required check', () => {
  const checks = { brief: { ...quality, bar: 0 }, quality, cut: { ...quality, bar: 1 } };
  const url = file('review.json', JSON.stringify(checks));
  expect(loadQuestion(url, 'review.json', ['brief', 'quality', 'cut']).checks).toEqual(checks);
  expect(loadQuestion(url, 'review.json', ['quality']).checks.quality).toEqual(quality);
});

it('accepts a quality-only file for a correctness reviewer and reports missing delivery checks', () => {
  const url = file('review.json', JSON.stringify({ quality }));
  expect(loadQuestion(url, 'review.json', ['quality']).checks).toEqual({ quality });
  expect(() => loadQuestion(url, 'review.json', ['brief', 'quality', 'cut'])).toThrow(/review\.json:1.*brief/);
});

it('rejects invalid or missing probability bars at the question source line', () => {
  const url = file('review.json', '');
  for (const bar of [-0.1, 1.1, '0.7', null]) {
    const source = JSON.stringify({ quality: { ...quality, bar } }, null, 2);
    writeFileSync(new URL('review.json', url), source);
    expect(() => loadQuestion(url, 'review.json')).toThrow(/review\.json:9.*bar/);
  }
  const { bar: _bar, ...withoutBar } = quality;
  writeFileSync(new URL('review.json', url), '{\n"quality": ' + JSON.stringify(withoutBar) + '}');
  expect(() => loadQuestion(url, 'review.json')).toThrow(/review\.json:2.*bar/);
});

it('locates duplicate keys, invalid criteria and malformed entries in the original file', () => {
  const url = file('review.json', '');
  const entry = JSON.stringify(quality);
  const cases: [string, RegExp][] = [
    ['{\n"quality":' + entry + ',\n"quality":' + entry + '}', /:3.*duplicate.*quality/],
    ['{\n"quality":' + entry.replace('"true":', '"true":"Yes",\n"true":') + '}', /:3.*duplicate.*true/],
    ['{\n"quality":' + entry.replace('"The result is wrong."', '\n42') + '}', /:3.*true/],
    ['{\n"quality":' + entry.replace('"false"', '"maybe"') + '}', /:2.*maybe/],
    ['{\n"quality":' + entry.replace('"noul"', '"choice"') + '}', /:2.*noul/],
    ['{\n"quality":' + entry.replace('"instructions":', '"instructions":"",\n"ignored":') + '}', /:3.*ignored/],
    ['{\n"quality":' + entry.replace('"bar":', '"minimumConfidence":') + '}', /:2.*minimumConfidence/],
    ['{\n"other":' + entry + '}', /:2.*other/],
    ['{\n"quality":[]}', /:2.*quality/],
    ['{}', /:1.*check/],
    ['{\n"quality":\n}', /:3.*invalid JSON/],
  ];
  for (const [source, expected] of cases) {
    writeFileSync(new URL('review.json', url), source);
    expect(() => loadQuestion(url, 'review.json')).toThrow(new RegExp('review\\.json' + expected.source));
  }
});

const score = { type: 'score', instructions: 'Read {{finding}}.', criteria: ['Style.', 'Rare.', 'Normal use.', 'Blocking.'], bar: { hold: 0.09, measuredOn: 'unmeasured' } };
it('can still read a score question from an older workflow', () => {
  const url = file('decision.json', JSON.stringify({ quality: score }));
  expect(loadQuestion(url, 'decision.json').checks.quality).toEqual(score);
});

it('declares the builder and all three reviewers in the shipped workflow', () => {
  const workflow = new URL('../assets/ticket/workflow.ts', import.meta.url);
  const source = readFileSync(workflow, 'utf8');
  expect(source).not.toMatch(/\b(?:host|signal|RunOptions|interface|await|signoff|land)\b|import\.meta|@obversa\/runtime/);
  expect(source.match(/\bexport\s+default\b/g)).toHaveLength(1);
  expect(source).toMatch(/export\s+default\s+defineJob\s*\(\s*loop\s*\(/);
  const builder = source.match(/body:\s*agentJob\(\{([^}]*)\}/)?.[1];
  expect(builder).toContain("engine: 'claude'");
  expect(builder).toContain("prompt('./prompts/implement.md')");
  expect(source).not.toMatch(/\bjudge\b/);
  expect(source).toContain("humanGate({ name: 'approve'");
  expect(source).toContain("synthesise: agentCheck({ engine: 'claude', prompt: prompt('./prompts/synthesise-findings.md') }),\n    verify: agentCheck({ engine: 'claude', prompt: prompt('./prompts/verify-item.md') })");
  expect(source).not.toContain('questions(');
  expect(source).toMatch(/review:\s*reviewPanel\s*\(/);
  const reviewers = [...source.matchAll(/name:\s*'([^']+)'\s*,\s*review:\s*agentCheck\(\{([^}]*)\}/g)];
  expect(reviewers.map((match) => match[1])).toEqual(['spec', 'standards', 'simplify']);
  for (const [, role, config] of reviewers) {
    expect(config).toContain("engine: 'codex'");
    const path = './prompts/review-' + role + '.md';
    expect(config).toContain("prompt('" + path + "')");
    expect(readFileSync(new URL(path, workflow), 'utf8')).toContain('{{diff}}');
  }
});

it('reports invalid score wording, thresholds and measured evidence with file and line', () => {
  const source = JSON.stringify({ quality: score }, null, 2);
  const url = file('decision.json', '');
  const cases = [
    ['{{finding}}', 'the finding', 'must identify {{finding}}'],
    ['"hold": 0.09', '"hold": 1.2', 'hold must be a probability'],
    ['"measuredOn": "unmeasured"', '"measuredOn": ""', 'measuredOn must be a nonempty string'],
  ];
  for (const [from, to, message] of cases as [string, string, string][]) {
    const line = source.slice(0, source.indexOf(from)).split('\n').length;
    writeFileSync(new URL('decision.json', url), source.replace(from, to));
    expect(() => loadQuestion(url, './decision.json')).toThrow('decision.json:' + line);
    expect(() => loadQuestion(url, './decision.json')).toThrow(message);
  }
});


it('references each copied prompt from a shipped workflow and each optional question from its decision', async () => {
  const { default: workflow } = await import('../assets/ticket/workflow.ts');
  const files = new Set<string>();
  const { default: project } = await import('../assets/ticket/project.workflow.ts');
  JSON.stringify([workflow, project], (_key, value) => {
    if (value?.kind === 'prompt' || value?.kind === 'questions') files.add(value.path);
    return value;
  });
  const root = new URL('../assets/ticket/', import.meta.url);
  const copied = ['prompts', 'questions'].flatMap(directory => {
    const dir = new URL(directory + '/', root);
    return existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
      .map(entry => './' + relative(fileURLToPath(root), join(entry.parentPath, entry.name))) : [];
  });
  const { observedDecisions } = await import('../assets/ticket/optional-decisions.js');
  const modules = {
    './questions/ready.ts': (await import('../assets/ticket/questions/ready.js')).default,
    './questions/review.ts': (await import('../assets/ticket/questions/review.js')).default,
    './questions/progress.ts': (await import('../assets/ticket/questions/progress.js')).default,
  };
  for (const [path, questions] of Object.entries(modules)) {
    expect(Object.values(observedDecisions).some(node => node.questions === questions)).toBe(true);
    files.add(path);
  }
  const { settings } = await import('../assets/ticket/obversa.config.js');
  files.add(settings.sessionPrompt);
  expect(copied.sort()).toEqual([...files].sort());
});
