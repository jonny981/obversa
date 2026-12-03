import type { LoopEvent, Outcome } from '@obversa/runtime';

const roles: Readonly<Record<string, string>> = {
  inputs: 'Intake', checks: 'Checks', 'review-change': 'Prepare diff', 'review-spec': 'Spec',
  'review-standards': 'Standards', 'review-simplify': 'Simplify', review: 'Collect reviews',
  'route-findings': 'Route review findings', 'apply-review': 'Apply review decisions', checkpoint: 'Save commit', signoff: 'Approval', land: 'Land',
};

export function ticketProgress(ticket: string, writer: string, report?: (line: string) => void) {
  let build = 1;
  let stopped: Outcome | undefined;
  const reviewers = new Set<string>();
  const entered = new Set<string>();
  const started = new Set<string>();
  const roleOf = (node: string) => node === 'build' ? writer : roles[node] ?? node;
  const prefixFor = (role: string) => ticket + ' · build ' + build + ' · ' + role;
  return {
    observe(event: LoopEvent) {
      if (event.kind === 'job:start') {
        const node = [...entered].find(name => event.path.includes(name));
        if (node !== undefined && !started.has(node)) {
          started.add(node);
          report?.(prefixFor(roleOf(node)) + ' · started');
        }
      }
      if (event.kind !== 'dag:node') return;
      const { node, phase, outcome } = event;
      const role = roleOf(node);
      if (node === 'build' && event.attempt && event.attempt > build) {
        build = event.attempt;
        reviewers.clear();
        stopped = undefined;
      }
      const prefix = prefixFor(role);
      if (phase === 'start') {
        entered.add(node);
      } else if (phase === 'done' && outcome) {
        const wasEntered = entered.delete(node);
        const ran = started.delete(node);
        if (outcome.status === 'pass') {
          if (node.startsWith('review-') && node !== 'review-change') reviewers.add(role);
          const detail = node === 'checks' && outcome.summary ? outcome.summary : ran ? 'passed' : 'reused';
          report?.(prefix + ' · ' + detail);
        } else if (outcome.revision?.target) {
          report?.(prefix + ' · sent back to ' + outcome.revision.target);
        } else if (wasEntered || outcome.status === 'paused') {
          const reason = outcome.summary ?? outcome.status;
          const reuse = [...reviewers].join(', ');
          let action = '';
          if (outcome.status === 'fail') {
            if (node === 'signoff') action = ' Read the approval decision before restarting.';
            else if (node === 'land') action = ' Check the destination against the approved commit before restarting.';
            else action = ' Restart retries ' + role + (node.startsWith('review-') && reuse ? ' and reuses ' + reuse : '') + '.';
          }
          stopped = { ...outcome, summary: prefix + ' · ' + reason + action };
          report?.(prefix + ' · ' + (outcome.status==='paused' && reason.startsWith('Host check stopped:') ? reason : outcome.status));
        }
      }
    },
    outcome(result: Outcome) {
      return stopped?.status === result.status ? { ...result, summary: stopped.summary } : result;
    },
  };
}
