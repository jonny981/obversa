import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseTree, printParseErrorCode, type Node, type ParseError } from 'jsonc-parser';

/** Plain JSON so a run can save the original wording and render it again. */
export interface WorkflowFile {
  readonly path: string;
  readonly sha256: string;
  readonly source: string;
}

function readFile(workflowUrl: string | URL, path: string): WorkflowFile {
  const filename = fileURLToPath(new URL(path, workflowUrl));
  let bytes: Buffer;
  try {
    bytes = readFileSync(filename);
  } catch (cause) {
    throw new Error(`${filename}:1: cannot read workflow file`, { cause });
  }
  return { path, sha256: createHash('sha256').update(bytes).digest('hex'), source: bytes.toString('utf8') };
}

function invalid(file: WorkflowFile, offset: number, message: string): never {
  const line = file.source.slice(0, offset).split(/\r\n|\r|\n/).length;
  throw new Error(`${file.path}:${line}: ${message}`);
}

export function readPrompt(workflowUrl: string | URL, path: string): WorkflowFile {
  const file = readFile(workflowUrl, path);
  if (!file.source.trim()) invalid(file, 0, 'prompt is empty');
  return file;
}

/** Copied workflows own this file. Copies made before it existed retain the shipped wording. */
export function readContinuePrompt(workflowUrl: string | URL, override?: string): WorkflowFile {
  const path = override ?? './prompts/continue-repairs.md';
  try { return readPrompt(workflowUrl, path); }
  catch (error) {
    if (override !== undefined || !(error instanceof Error) || (error.cause as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    return readPrompt(import.meta.url, '../assets/runtime/continue-repairs.md');
  }
}

export function renderPrompt(file: WorkflowFile, inputs: Readonly<Record<string, string>>): string {
  return file.source.replace(/\{\{([^{}]*?)\}\}/g, (_, token: string, offset: number) => {
    const name = token.trim();
    if (!Object.hasOwn(inputs, name) || typeof inputs[name] !== 'string') {
      invalid(file, offset, `missing prompt input "${name}"`);
    }
    return inputs[name]!;
  });
}

export function loadPrompt(workflowUrl: string | URL, path: string, inputs: Readonly<Record<string, string>>) {
  const file = readPrompt(workflowUrl, path);
  return { ...file, text: renderPrompt(file, inputs) };
}

type ReviewCheck = 'brief' | 'quality' | 'cut';
interface ReviewQuestion {
  type: 'noul';
  instructions: string;
  criteria: { true: string; false: string };
  bar: number;
}

interface ScoreQuestion {
  type: 'score';
  instructions: string;
  criteria: string[];
  bar: { hold: number; measuredOn: string };
}

export function loadQuestion(workflowUrl: string | URL, path: string, requiredChecks: readonly ReviewCheck[] = []) {
  const file = readFile(workflowUrl, path);
  const errors: ParseError[] = [];
  const root = parseTree(file.source, errors, { disallowComments: true });
  const error = errors[0];
  if (error) invalid(file, error.offset, `invalid JSON (${printParseErrorCode(error.error)})`);

  function fields(object: Node | undefined, name: string, allowed: string[], parentOffset = 0) {
    if (object?.type !== 'object') invalid(file, object?.offset ?? parentOffset, `${name} must be an object`);
    const entries = new Map<string, Node>();
    for (const property of object.children ?? []) {
      const [key, value] = property.children!;
      const field = key!.value as string;
      if (!allowed.includes(field)) invalid(file, key!.offset, `unknown ${name} field "${field}"`);
      if (entries.has(field)) invalid(file, key!.offset, `duplicate field "${field}"`);
      entries.set(field, value!);
    }
    return entries;
  }

  function text(node: Node | undefined, name: string, parentOffset: number): string {
    if (node?.type !== 'string' || !node.value.trim()) {
      invalid(file, node?.offset ?? parentOffset, `${name} must be a nonempty string`);
    }
    return node.value as string;
  }

  function probability(node: Node | undefined, name: string, parentOffset: number): number {
    if (node?.type !== 'number' || !Number.isFinite(node.value) || node.value < 0 || node.value > 1) {
      invalid(file, node?.offset ?? parentOffset, `${name} must be a probability from 0 to 1`);
    }
    return node.value as number;
  }

  const entries = fields(root, 'checks', ['brief', 'quality', 'cut']);
  if (!entries.size) invalid(file, root!.offset, 'expected at least one review check');
  for (const check of requiredChecks) {
    if (!entries.has(check)) invalid(file, root!.offset, `missing question for "${check}"`);
  }

  const checks: Partial<Record<ReviewCheck, ReviewQuestion | ScoreQuestion>> = {};
  for (const [name, node] of entries) {
    const entry = fields(node, name, ['type', 'instructions', 'criteria', 'bar']);
    const type = entry.get('type');
    const instructionsNode = entry.get('instructions');
    const instructions = text(instructionsNode, name + '.instructions', node.offset);
    const criteria = entry.get('criteria');
    const bar = entry.get('bar');
    if (type?.value === 'score') {
      if (!/\{\{\s*finding\s*\}\}/u.test(instructions)) {
        invalid(file, instructionsNode!.offset, name + '.instructions must identify {{finding}}');
      }
      if (criteria?.type !== 'array' || criteria.children?.length !== 4) {
        invalid(file, criteria?.offset ?? node.offset, name + '.criteria must describe four ordered impact levels');
      }
      const levels = criteria.children.map(level => text(level, name + '.criteria', criteria.offset));
      if (new Set(levels).size !== 4) invalid(file, criteria.offset, name + '.criteria needs four different levels');
      const bars = fields(bar, name + '.bar', ['hold', 'measuredOn'], node.offset);
      const hold = probability(bars.get('hold'), name + '.bar.hold', bar!.offset);
      const measuredOn = text(bars.get('measuredOn'), name + '.bar.measuredOn', bar!.offset);
      checks[name as ReviewCheck] = { type: 'score', instructions, criteria: levels, bar: { hold, measuredOn } };
    } else if (type?.value === 'noul') {
      const answers = fields(criteria, name + '.criteria', ['true', 'false'], node.offset);
      const yes = text(answers.get('true'), name + '.criteria.true', criteria!.offset);
      const no = text(answers.get('false'), name + '.criteria.false', criteria!.offset);
      checks[name as ReviewCheck] = { type: 'noul', instructions, criteria: { true: yes, false: no }, bar: probability(bar, name + '.bar', node.offset) };
    } else invalid(file, type?.offset ?? node.offset, name + '.type must be "score" or "noul"');
  }
  renderPrompt(file, { finding: '' });
  return { ...file, checks };
}

export function readSameChangeQuestion(workflowUrl: string | URL, override?: string) {
  let file: WorkflowFile;
  try { file = readFile(workflowUrl, override ?? './questions/same-change.json'); }
  catch (error) {
    if (override !== undefined || !(error instanceof Error) || (error.cause as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    file = readFile(import.meta.url, '../assets/runtime/same-change.json');
  }
  let value;
  try { value = JSON.parse(file.source); }
  catch { return invalid(file, 0, 'invalid same-change question JSON'); }
  const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
  if (value?.type !== 'noul' || !text(value.instructions) || !text(value.criteria?.true) || !text(value.criteria?.false)
      || typeof value.bar !== 'number' || !(value.bar >= 0 && value.bar <= 1) || !text(value.measurement?.model)) {
    return invalid(file, 0, 'same-change needs a Noul question, true/false criteria, probability bar and measurement.model');
  }
  const question = { type: 'noul', instructions: value.instructions as string, criteria: { true: value.criteria.true as string, false: value.criteria.false as string } };
  return { ...file, question, bar: value.bar as number, model: value.measurement.model as string };
}
