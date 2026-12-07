import { agentCheck, defineJob, humanGate, loop, prompt, tickets } from '@obversa/builtin-workflows';
import { ticket } from './workflow.js';
import { issue } from './issue.js';

export default defineJob(loop({
  name: 'deliver project',
  over: tickets.linear({ project: 'PROJECT-ID', state: 'ready' }),
  brief: prompt('./prompts/project-brief.md'),
  order: ['unblocked', 'priority', 'most-unblocking'],
  body: ticket,
  issue,
  review: {
    plan: agentCheck({ engine: 'claude', prompt: prompt('./prompts/review-plan.md') }),
    agree: humanGate({ name: 'agree-plan', prompt: prompt('./prompts/agree-plan.md') }),
  },
  max: 50,
}));
