import { projectMain, type ProjectSettings } from '@obversa/builtin-workflows';
import { connectProject, storedApprovals } from './operator-bindings.js';
import { githubLinearBindings, type ProductionProject } from './project-bindings.js';
import workflow from './workflow.js';

const deployment = {
  linear: {
    apiKey: process.env.LINEAR_API_KEY ?? '',
    // Choose the team for proposed issues when the Linear project spans multiple teams.
    ...(process.env.OBVERSA_LINEAR_NEW_ISSUE_TEAM_ID && { newIssueTeamId: process.env.OBVERSA_LINEAR_NEW_ISSUE_TEAM_ID }),
    deliveredStateId: process.env.OBVERSA_LINEAR_DELIVERED_STATE_ID ?? '',
  },
  github: {
    repository: process.env.OBVERSA_GITHUB_REPO ?? '',
    branch: 'main',
    token: process.env.GITHUB_TOKEN ?? '',
    requiredChecks: [{ name: 'REQUIRED-CHECK-NAME', appId: 0 }], // Match the names and publishers required by your repository.
  },
  connect: connectProject,
  approvals: storedApprovals,
} satisfies ProductionProject;

export const settings = {
  sessionPrompt: './prompts/session.md',
  engines: {
    claude: { adapter: 'claude-cli', model: 'claude-sonnet-4-5' },
    codex: { adapter: 'codex-cli', model: 'gpt-5.6-luna' },
    jev: { adapter: 'jev-api', model: 'jev-1.14.0' },
  },
  intake: { excludeBlocked: true },
  workerTimeoutMs: 3_600_000,
  tokenBudget: 250_000,
  records: './records',
  worktrees: './worktrees',
  projectRules: 'Preserve public behaviour and keep the change within the ticket.',
  openItems: '',
  bindings: githubLinearBindings(deployment),
} satisfies ProjectSettings;

export const start = () => projectMain(new URL('./workflow.ts', import.meta.url), workflow, settings);
