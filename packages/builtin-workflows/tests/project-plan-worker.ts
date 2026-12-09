import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runProjectPlan } from '../src/project-plan.js';
import { ticketInbox } from '../src/ticket-inbox.js';
import { readPrompt } from '../src/workflow-files.js';
import { scriptedEngine, seat } from './scripted-engine.js';

const [cwd, mode] = process.argv.slice(2) as [string, string];
const { callbacks, recordTo } = await ticketInbox(cwd, 'fixture')('A');
const planner = scriptedEngine('planner', [async () => {
  await appendFile(join(cwd, 'calls'), 'review\n');
  if (mode === 'error') throw Error('plan provider unavailable');
  if (mode === 'empty') return '';
  if (mode === 'keep-current') return JSON.stringify({proposals:[]});
  if (mode === 'malformed') return '{"proposals":[{"kind":"drop"}]}';
  return JSON.stringify({ proposals: [{ kind: 'drop', id: 'B', reason: 'Already delivered.', evidence: 'A included B.' }] });
}]);
const outcome = await runProjectPlan({
  snapshot: { goal: 'Deliver', description: '', issues: [{ id: 'B', title: 'B', brief: '', state: 'ready', priority: 1, blockedBy: [], relations: [] }] },
  delivered: { id: 'A', title: 'A', outcome: 'Delivered', files: [], decisions: [],
    ...(mode === 'missing-tree' && {candidate: {base: '1'.repeat(40), tree: '2'.repeat(40)}}) },
  seat: seat(planner, 'planner'), gate: 'agree-plan',
  planPrompt: readPrompt(import.meta.url, '../assets/ticket/prompts/review-plan.md'),
  agreePrompt: readPrompt(import.meta.url, '../assets/ticket/prompts/agree-plan.md'),
  apply: async () => { throw Error('Unexpected plan write'); },
}, { cwd, recordTo, callbacks: mode === 'kill' ? { ...callbacks, async post(request) {
  const posted = await callbacks.post(request);
  // Kill this worker with the request durable and the agreement node still in flight.
  process.kill(process.pid, 'SIGKILL');
  return posted;
} } : callbacks });
console.log(JSON.stringify(outcome));
