import {
  agentCheck, agentJob, commandSucceeds, curate, dag, defineJob, humanGate,
  loop, prompt, pullRequestJob, reviewPanel, tickets,
} from '@obversa/builtin-workflows';

import issue from './issue.js';
const build = loop({
  name: 'build',
  body: agentJob({ label: 'implement', engine: 'claude', session: 'continue', prompt: prompt('./prompts/implement.md'), memory: curate() }),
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
  stop: { done: 'checkpoint', repair: 'repeat', stalled: 'session' },
  commit: true,
});

export const ticket = dag({
  name: 'ticket',
  worktree: { from: 'main' },
  nodes: {
    build,
    approve: { needs: ['build'], job: humanGate({ name: 'approve', prompt: prompt('./prompts/approve.md') }) },
    ship: { needs: ['approve'], job: pullRequestJob({ base: 'main' }) },
  },
});

export default defineJob(loop({
  name: 'project', body: ticket, issue,
  over: tickets.linear({ project: 'PROJECT-ID', state: 'ready' }),
  max: 50,
}));
