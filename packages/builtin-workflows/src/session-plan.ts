import { agreedChanges, type ProjectChange } from './project-plan.js';

export type PlanChoice = { decision: 'agree' | 'reject' } | { decision: 'edit'; title: string; brief: string };
export interface SessionPlan {
  proposals: readonly ProjectChange[];
  choices: Record<string, PlanChoice>;
  destination?: string;
  labels?: readonly (string | null)[];
  original?: readonly ProjectChange[];
  before?: readonly ({title: string; brief: string} | null)[];
  error?: string;
}

/** Only proposal wording is editable. Issue identity and delivery evidence come from the saved request. */
export function readSessionPlan(original: readonly ProjectChange[], text: string, previous?: SessionPlan): SessionPlan {
  try {
    const drafts: unknown = JSON.parse(text);
    if (!Array.isArray(drafts) || drafts.length !== original.length || !original.length) throw Error();
    const choices: Record<string, PlanChoice> = {};
    const proposals = original.map((row, index) => {
      const draft = drafts[index];
      if (!draft || typeof draft !== 'object' || Array.isArray(draft) ||
        Object.keys(draft).some(key => !Object.hasOwn(row,key)) ||
        Object.entries(row).some(([key,value]) => key !== 'title' && key !== 'brief' && draft[key] !== value)) throw Error();
      let proposal = row;
      if (row.kind !== 'drop') {
        if (typeof draft.title !== 'string' || !draft.title.trim() || typeof draft.brief !== 'string' || !draft.brief.trim()) throw Error();
        proposal = { ...row, title: draft.title, brief: draft.brief };
      }
      const key = String(index + 1);
      const choice = previous?.choices[key];
      if (choice && JSON.stringify(previous?.proposals[index]) === JSON.stringify(proposal)) choices[key] = choice;
      return proposal;
    });
    return { proposals, choices };
  } catch {
    return { proposals: previous?.proposals ?? original, choices: previous?.choices ?? {},
      error: 'The plan draft is unreadable. Ask for a correction that keeps every proposal in order and edits only its title and brief.' };
  }
}

export function checkPlanChoice(proposal: ProjectChange, value: unknown): PlanChoice {
  agreedChanges([proposal], {'1':value});
  return value as PlanChoice;
}

export function planAnswers(original: readonly ProjectChange[], plan: SessionPlan) {
  if (plan.error) throw Error(plan.error);
  const answers = { ...plan.choices };
  plan.proposals.forEach((proposal, index) => {
    const key = String(index + 1);
    const prior = original[index];
    if (answers[key]?.decision === 'agree' && prior && prior.kind !== 'drop' && proposal.kind !== 'drop' &&
      (prior.title !== proposal.title || prior.brief !== proposal.brief)) {
      answers[key] = { decision: 'edit', title: proposal.title, brief: proposal.brief };
    }
  });
  agreedChanges(original, answers);
  return answers;
}
