import type { JobContext } from '@obversa/runtime';
import { validateDecisionQuestions, type DecisionQuestions, type DecisionValues } from './typed-decision.js';

export const decisionFact = <const Name extends string>(name: Name) => ({ kind: 'fact', name } as const);
export const ticketFacts = {
  intake: { ticket: decisionFact('intake.ticket'), blockers: decisionFact('intake.blockers') },
  deliveries: decisionFact('deliveries'), checks: decisionFact('checks'), review: decisionFact('review'),
  loop: { history: decisionFact('loop.history') }, budget: decisionFact('budget'),
};

type Output<Value> = { readonly kind: 'decision-output'; readonly stage: string; readonly property: string; readonly __value?: Value };
export type OutputValue<Reference> = Reference extends Output<infer Value> ? Value : never;
export function decisionValue<Value>(ctx: Pick<JobContext, 'needs'>, reference: Output<Value>): Value {
  const outcome = ctx.needs?.[reference.stage];
  const data = outcome?.data as { properties?: Record<string, unknown> } | undefined;
  if (outcome?.status !== 'pass' || !data?.properties || !Object.hasOwn(data.properties, reference.property)) {
    throw new TypeError('Missing decision output ' + reference.stage + '.' + reference.property);
  }
  return data.properties[reference.property] as Value;
}
export type DecisionFact = { readonly kind: 'fact'; readonly name: string } | Output<boolean | string | number | null>;
type BranchKeys<P> = P extends { type: 'noul' } ? 'true' | 'false'
  : P extends { type: 'choice'; levels: infer L } ? keyof L & string
  : P extends { type: 'score'; levels: infer L extends readonly string[] } ? Extract<keyof L, `${number}`>
  : never;
type On<Q extends DecisionQuestions> = {
  [K in keyof Q & string]: { readonly property: K; readonly branches: Readonly<Record<BranchKeys<Q[K]>, string>> }
}[keyof Q & string];

export interface TicketDecision {
  readonly kind: 'decision';
  readonly name: string;
  readonly engine: string;
  readonly rule?: string;
  readonly questions: DecisionQuestions;
  readonly facts: Readonly<Record<string, DecisionFact>>;
  readonly on: { readonly property: string; readonly branches: Readonly<Record<string, string>> };
  readonly output: Readonly<Record<string, Output<string | number | boolean | null>>>;
}

export function defineQuestions<const Q extends DecisionQuestions>(questions: Q): Q {
  validateDecisionQuestions(questions);
  return questions;
}

type Options<Q extends DecisionQuestions> = {
  readonly name: string; readonly engine: string; readonly rule?: string; readonly questions: Q;
  readonly facts: Readonly<Record<string, DecisionFact>>;
};
type Authored<Q extends DecisionQuestions> = Options<Q> & {
  readonly kind: 'decision';
  readonly output: { readonly [K in keyof Q]: Output<DecisionValues<Q>[K]> };
};

export function decision<const Q extends DecisionQuestions>(options: Options<Q> & { readonly on: On<NoInfer<Q>> }): Authored<Q> & { readonly on: On<Q> };
export function decision<const Q extends DecisionQuestions>(options: Options<Q> & { readonly on?: undefined }): Authored<Q>;
export function decision<const Q extends DecisionQuestions>(options: Options<Q> & { readonly on?: On<Q> }) {
  const { name, on, questions } = options;
  if (on) {
    const property = questions[on.property];
    if (!property) throw new TypeError(name + ': unknown decision property ' + on.property);
    const keys = Object.keys(property.levels).sort();
    if (JSON.stringify(keys) !== JSON.stringify(Object.keys(on.branches).sort()) ||
        Object.values<string>(on.branches).some(target => !target.trim())) {
      throw new TypeError(name + ': declare one branch destination for every level of ' + on.property);
    }
  }
  const output = Object.fromEntries(Object.keys(questions).map(property =>
    [property, { kind: 'decision-output', stage: name, property }])) as { readonly [K in keyof Q]: Output<DecisionValues<Q>[K]> };
  return { kind: 'decision' as const, ...options, output };
}
