import type { BindProject, ProjectBindings, ProjectSettings } from '@obversa/builtin-workflows';
import { githubDestination, protectedGithubTarget, type GitHubSettings } from './github-target.js';
import { linearTracker, type LinearSettings } from './linear-tracker.js';

type Host = ProjectBindings['host'];
type Target = Host['target'];

export interface ProductionProject {
  readonly linear: LinearSettings;
  readonly github: GitHubSettings;
  approvals?(settings: ProjectSettings, destination: string, ticket: string, mode?: 'existing'): ReturnType<NonNullable<Host['approvals']>>;
  /** Connect the installed engine adapters, Curate, and a dedicated worktree host with stored approvals. */
  connect: ((settings: ProjectSettings, destination: string) => Promise<{
    readonly engines: ProjectBindings['engines'];
    readonly curate: ProjectBindings['curate'];
    readonly open: Host['open'];
    readonly approvals: NonNullable<Host['approvals']>;
    readonly checkpoint: NonNullable<Target['checkpoint']>;
    readonly signoff: Target['signoff'];
  }>) & { readonly requiredEnvironment?: readonly string[] };
}

export function githubLinearBindings(project: ProductionProject): BindProject {
  const setupIssues = [
    ...Object.entries({
      LINEAR_API_KEY: project.linear.apiKey,
      OBVERSA_LINEAR_DELIVERED_STATE_ID: project.linear.deliveredStateId,
      OBVERSA_GITHUB_REPO: project.github.repository,
      GITHUB_TOKEN: project.github.token,
    }).filter(([, value]) => !value.trim()).map(([name]) => 'Set ' + name + ' for the ticket workflow.'),
    ...(project.connect.requiredEnvironment ?? []).filter(name => !process.env[name]?.trim())
      .map(name => 'Set ' + name + ' for the project connection.'),
    ...(project.github.requiredChecks.some(check => check.name === 'REQUIRED-CHECK-NAME')
      ? ['obversa.config.ts: replace REQUIRED-CHECK-NAME with the required GitHub check name'] : []),
    ...(project.github.requiredChecks.some(check => check.appId === 0)
      ? ['obversa.config.ts: replace the sample GitHub App ID 0 (appId) with the App ID that publishes the required check'] : []),
  ];
  const bind: BindProject = async settings => {
    if (setupIssues.length) throw new Error(setupIssues.join('\n'));
    const connected = await project.connect(settings, githubDestination(project.github));
    const tracker = linearTracker({ ...project.linear, ...settings.intake });
    return {
      engines: connected.engines,
      curate: connected.curate,
      tracker,
      host: {
        branch: project.github.branch,
        target: protectedGithubTarget(project.github, {
          checkpoint: (candidate, ctx) => connected.checkpoint(candidate, ctx),
          signoff: (candidate, question, ctx, gate) => connected.signoff(candidate, question, ctx, gate),
        }),
        approvals: ticket => connected.approvals(ticket),
        open: (ticket, branch) => connected.open(ticket, branch),
      },
    };
  };
  const openApprovals = project.approvals;
  return Object.assign(bind, { setupIssues, ...(openApprovals && {
    approvals(settings: ProjectSettings, ticket: string, mode?: 'existing') {
      if (!project.github.repository.trim()) throw new Error('Set OBVERSA_GITHUB_REPO to locate the stored ticket approval.');
      return openApprovals(settings, githubDestination(project.github), ticket, mode);
    },
  }) });
}
