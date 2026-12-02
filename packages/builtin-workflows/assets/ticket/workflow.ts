import {
  agentCheck, agentJob, commandSucceeds, curate, dag, decision, defineJob, humanGate,
  loop, prompt, pullRequestJob, reviewPanel, ticketFacts, tickets,
} from '@obversa/builtin-workflows';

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

const build = loop({
  name: 'build',
  body: agentJob({ label: 'implement', engine: 'claude', prompt: prompt('./prompts/implement.md'), memory: curate() }),
  until: [commandSucceeds('pnpm', ['typecheck']), commandSucceeds('pnpm', ['test']),
    commandSucceeds('node', ['--eval'], { script: './acceptance.cjs' })],
  // Reviewers find issues, synthesis merges them, and the verifier decides what goes back to the builder.
  review: reviewPanel({
    reviewers: [
      { name: 'spec', review: agentCheck({ engine: 'codex', prompt: prompt('./prompts/review-spec.md') }) },
      { name: 'standards', review: agentCheck({ engine: 'codex', prompt: prompt('./prompts/review-standards.md') }) },
      { name: 'simplify', review: agentCheck({ engine: 'codex', prompt: prompt('./prompts/review-simplify.md') }) },
    ],
    synthesise: agentCheck({ engine: 'claude', prompt: prompt('./prompts/synthesise-findings.md') }),
    verify: agentCheck({ engine: 'claude', prompt: prompt('./prompts/verify-item.md') }),
  }),
  commit: true,
});

const ticket = dag({
  name: 'ticket',
  worktree: { from: 'main' },
  nodes: {
    ready, build, route, progress,
    approve: { needs: ['build'], job: humanGate({ name: 'approve', prompt: prompt('./prompts/approve.md') }) },
    ship: { needs: ['approve'], job: pullRequestJob({ base: 'main' }) },
  },
});

export default defineJob(loop({
  name: 'project', body: ticket,
  over: tickets.linear({ project: 'PROJECT-ID', state: 'ready' }),
  max: 50,
}));
