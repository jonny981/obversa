import { decision, ticketFacts } from '@obversa/builtin-workflows';
import readiness from './questions/ready.js';
import review from './questions/review.js';
import repair from './questions/progress.js';

const ready = decision({ name: 'ready', engine: 'jev', questions: readiness, rule: 'ticket eligibility',
  facts: { ticket: ticketFacts.intake.ticket, blockers: ticketFacts.intake.blockers, deliveries: ticketFacts.deliveries },
  on: { property: 'readiness', branches: { start: 'build', wait: 'defer' } } });
const route = decision({ name: 'route', engine: 'jev', questions: review, rule: 'verified findings',
  facts: { checks: ticketFacts.checks, review: ticketFacts.review, readiness: ready.output.readiness },
  on: { property: 'nextStep', branches: { send_back: 'progress', seek_approval: 'done' } } });
const progress = decision({ name: 'progress', engine: 'jev', questions: repair, rule: 'repair stop rule',
  facts: { history: ticketFacts.loop.history, review: ticketFacts.review, budget: ticketFacts.budget,
    hasContradictions: route.output.hasContradictions },
  on: { property: 'improving', branches: { true: 'repeat', false: 'pause' } } });

export const observedDecisions = { ready, route, progress };
