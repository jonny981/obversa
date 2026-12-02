/** A block may be run directly or connected to another block. Each invocation of
 * a chain owns its output map, including when two tickets run concurrently. */
type Outputs = Map<symbol, unknown>;
interface OutputRef<K> { readonly source: symbol; readonly name: string; readonly field: string; readonly values?: K }

export interface Block<I, O> {
  readonly name: string;
  readonly arms?: Readonly<Record<string, Block<never, unknown> | typeof pass>>;
  readonly steps?: readonly Block<never, unknown>[];
  readonly run: (input: I, outputs?: Outputs) => Promise<O>;
  output<K extends keyof O & string>(field: K): OutputRef<O[K]>;
}

export function block<I, O>(name: string, job: (input: I, outputs: Outputs) => O | Promise<O>): Block<I, O> {
  const source = Symbol(name);
  return {
    name,
    output: field => ({ source, name, field }),
    async run(input, outputs = new Map()) {
      const result = await job(input, outputs);
      outputs.set(source, result);
      return result;
    },
  };
}

export const pass = 'pass' as const;
type AnyBlock = Block<never, unknown>;
export type Input<B> = B extends Block<infer I, infer _O> ? I : never;
export type Output<B> = B extends Block<infer _I, infer O> ? O : never;
export type Connected<B extends readonly AnyBlock[]> = B extends readonly [infer A extends AnyBlock, infer C extends AnyBlock, ...infer R extends AnyBlock[]]
  ? [Output<A>] extends [Input<C>] ? Connected<[C, ...R]> : never : unknown;
export type Last<B extends readonly AnyBlock[]> = B extends readonly [...unknown[], infer L] ? L : never;

export function chain<const B extends readonly [AnyBlock, ...AnyBlock[]]>(...jobs: B & Connected<B>): Block<Input<B[0]>, Output<Last<B>>> {
  const composition = block<Input<B[0]>, Output<Last<B>>>(jobs.map(job => job.name).join(' → '), async (input, outputs) => {
    let value: unknown = input;
    for (const job of jobs) value = await job.run(value as never, outputs);
    return value as Output<Last<B>>;
  });
  return { ...composition, steps: jobs.flatMap(job => job.steps ?? [job]) };
}

/** All arms accept the same input. A pass arm returns that same value. */
export function branch<K extends string, I, O>(
  ref: OutputRef<K>, arms: Record<NoInfer<K>, Block<I, O> | typeof pass> & (I extends O ? unknown : Partial<Record<K, Block<I, O>>>),
): Block<I, O> {
  const choice = block<I, O>('branch on ' + ref.name + '.' + ref.field, async (input, outputs) => {
    if (!outputs.has(ref.source)) throw new Error(ref.name + ' must run before this branch');
    const value = (outputs.get(ref.source) as Record<string, K>)[ref.field]!;
    if (!Object.hasOwn(arms, value)) throw new Error('Missing branch for ' + value);
    const arm = arms[value];
    return arm === pass ? input as unknown as O : arm.run(input, outputs);
  });
  return { ...choice, arms };
}


/** Draw a composed issue or a standalone block without running any jobs. */
export function renderBlockMermaid(root: Block<never, unknown>): string {
  const lines = ['flowchart TD'];
  const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('|', '&#124;').replaceAll('\n', ' ');
  let next = 0;
  type Edge = { id: string; label?: string };
  function draw(job: Block<never, unknown>, previous: Edge[]): Edge[] {
    if (job.steps) return job.steps.reduce<Edge[]>((ends, step) => draw(step, ends), previous);
    const id = 'b' + next++;
    lines.push('  ' + id + (job.arms ? '{"' : '["') + escape(job.name) + (job.arms ? '"}' : '"]'));
    for (const edge of previous) lines.push('  ' + edge.id + ' -->' + (edge.label ? '|' + escape(edge.label) + '|' : '') + ' ' + id);
    if (!job.arms) return [{ id }];
    return Object.entries(job.arms).flatMap(([label, arm]) => arm === pass ? [{ id, label }] : draw(arm, [{ id, label }]));
  }
  const ends = draw(root, []);
  if (ends.some(end => end.label)) {
    lines.push('  done(["Done"])');
    for (const edge of ends) lines.push('  ' + edge.id + ' -->' + (edge.label ? '|' + escape(edge.label) + '|' : '') + ' done');
  }
  return lines.join('\n');
}
