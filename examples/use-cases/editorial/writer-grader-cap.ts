import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

import { claude } from '@obversa/engine-claude-cli';
import { codex } from '@obversa/engine-codex-cli';
import { jev } from '@obversa/engine-jev-api';
import {
  briefFromFile,
  formatEvent,
  decision,
  person,
  run,
  stage,
  workflow,
  type TeamSeat,
} from '@obversa/runtime';
import { recordedDecision } from '@obversa/runtime/testing';

interface EditorialEngines {
  readonly claude: (model: string) => TeamSeat;
  readonly codex: (model: string) => TeamSeat;
}

const realEngines: EditorialEngines = { claude, codex };

/**
 * The decision that decides whether the draft goes round again: Jev over the
 * TypeSafe API when DECISION=jev, otherwise the answers recorded in decision.json
 * beside the brief, one set per round, so the file runs offline.
 */
const decisionSeat = process.env.DECISION === 'jev' ? jev() : recordedDecision('decision.json');

/**
 * A writer, a strict grader from another model family, a decision, and an
 * editor. The writer drafts the post. The grader reads it against the house
 * style and returns findings that name the line and the rule; the writer
 * runs again with them. The decision step assesses when another round is worth it.
 * When the grader passes the draft, or the decision lets it stand, the run
 * stops for the editor, who decides whether it is published. When the decision
 * ends the rounds without letting the draft stand, the run fails and nothing
 * is published.
 */
function createEditorial(decisionSeat: TeamSeat, engines: EditorialEngines = realEngines) {
  return workflow('writer-grader-cap', {
    brief: briefFromFile('briefs/post.md'),
    options: { timeout: '10m' },

    roles: {
      write: engines.claude('claude-sonnet-4-5'),
      grade: [engines.codex('gpt-5.6-luna')],
      editor: person('Publish this post?'),
    },

    stages: [
      stage('draft', {
        agent: 'write',
        writes: 'posts/draft.md',
        desc: 'Write the post from the brief, in the house style.',
        gate: 'The draft holds against every rule in style/house.md, as read by a grader from another model family.',
        reviewedBy: 'grade',
        // The decision. After a round the grader did not pass, Jev reads the
        // findings and the rounds so far and says whether another round is
        // worth it, for a finding tagged block too. The
        // rounds end when Jev stops them or the grader passes the draft.
        refine: decision(decisionSeat),
      }),

      stage('publish', {
        input: 'editor',
        desc: 'Put the graded draft in front of the editor.',
        gate: 'The editor has said publish.',
        sendsBackTo: 'draft',
      }),
    ],
  });
}

// The review loop watches what changed in the worktree between drafts, so
// the folder is a Git repository. A folder that isn't one yet becomes one.
if (!existsSync('.git')) {
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=editorial', '-c', 'user.email=editorial@example.invalid', ...args], { stdio: 'ignore' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'the brief and the house style');
}

const result = await run(createEditorial(decisionSeat), {
  onEvent: (event) => console.log(formatEvent(event)),
  recordTo: 'records/writer-grader-cap.jsonl',
});
console.log(JSON.stringify(result.outcome, null, 2));
