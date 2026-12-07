import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ProjectBindings, ProjectChange, ProjectSnapshot, ProjectSource } from '@obversa/builtin-workflows';

type Connection<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
const pageInfo = 'pageInfo { hasNextPage endCursor }';

export interface LinearSettings {
  readonly apiKey: string;
  readonly newIssueTeamId?: string;
  readonly excludeBlocked?: boolean;
  readonly deliveredStateId: string;
}

export function linearTracker(settings: LinearSettings, fetcher: typeof fetch = fetch) {
  if (!settings.apiKey.trim() || !settings.deliveredStateId.trim()) {
    throw new Error('Set the Linear API key and delivered workflow state ID');
  }

  async function query<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const response = await fetcher('https://api.linear.app/graphql', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { Authorization: settings.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      });
      const payload = await response.json().catch(() => null) as {
        data?: T; errors?: { extensions?: { code?: string } }[];
      } | null;
      const limited = response.status === 429 || payload?.errors?.some(error => error.extensions?.code === 'RATELIMITED');
      if (limited || response.status >= 500) {
        const header = response.headers.get('retry-after');
        const wait = header === null ? 250 * (attempt + 1) : Number(header) * 1000;
        if (attempt < 2 && Number.isFinite(wait) && wait >= 0 && wait <= 5_000) {
          await delay(wait);
          continue;
        }
      }
      if (!response.ok || payload?.errors?.length || payload?.data == null) {
        throw new Error(limited ? 'Linear rate limit prevented the request. Retry after it resets.' : 'Linear request failed (HTTP ' + response.status + ')');
      }
      return payload.data;
    }
  }

  async function* pages<T>(read: (after: string | null) => Promise<Connection<T>>, first?: Connection<T>) {
    let cursor: string | null = null;
    const seen = new Set<string>();
    for (;;) {
      const { nodes, pageInfo }: Connection<T> = first ?? await read(cursor);
      first = undefined;
      yield* nodes;
      if (!pageInfo.hasNextPage) return;
      if (!pageInfo.endCursor || seen.has(pageInfo.endCursor)) throw new Error('Linear gave an invalid page cursor');
      cursor = pageInfo.endCursor;
      seen.add(cursor);
    }
  }

  async function blockersFor(id: string) {
    type Relation = { type: string; issue?: { id?: string; state?: { type?: string } } };
    const blockers: { id: string; state: string }[] = [];
    for await (const relation of pages(async after => {
      const result = await query<{ issue: { inverseRelations: Connection<Relation> } }>(
        'query Blockers($id: String!, $after: String) { issue(id: $id) { inverseRelations(first: 50, after: $after) { nodes { type issue { id state { type } } } ' + pageInfo + ' } } }',
        { id, after },
      );
      return result.issue.inverseRelations;
    })) {
      if (relation.type !== 'blocks') continue;
      const blocker = relation.issue?.id;
      const state = relation.issue?.state?.type;
      if (typeof blocker !== 'string' || !blocker.trim() || typeof state !== 'string' || !state.trim()) {
        throw new Error('Linear omitted the blocker ID and state for ticket ' + id);
      }
      blockers.push({ id: blocker, state });
    }
    return blockers;
  }

  type Issue = {
    id: string; identifier: string; title: string; description: string | null; priority: number;
    state: { id: string; type: string }; project: { id: string } | null; team: { id: string };
  };
  const fields = 'id identifier title description priority state { id type } project { id } team { id }';

  async function findIssue(id: string) {
    const result = await query<{ issues: Connection<Issue> }>(
      'query ProjectIssueById($id: ID!) { issues(first: 1, filter: {id: {eq: $id}}) { nodes { ' + fields + ' } } }',
      { id });
    return result.issues.nodes[0];
  }

  async function states(team: string) {
    type State = { id: string; name: string; type: string };
    const list: State[] = [];
    for await (const state of pages(async after => {
      const result = await query<{team: {states: Connection<State>}}>(
        'query ProjectStates($team: String!, $after: String) { team(id: $team) { states(first: 50, after: $after) { nodes { id name type } ' + pageInfo + ' } } }',
        { team, after });
      return result.team.states;
    })) list.push(state);
    return list;
  }

  async function project(source: ProjectSource): Promise<ProjectSnapshot> {
    const { project: goal } = await query<{ project: { name: string; description: string; content: string | null } }>(
      'query ProjectGoal($project: String!) { project(id: $project) { name description content } }', { project: source.project });
    const issues = new Map<string, ProjectSnapshot['issues'][number]>();
    type Link = { type: string; peer: { id: string; state: { type: string } } };
    type IssueWithLinks = Issue & { relations: Connection<Link>; inverseRelations: Connection<Link> };
    const linkFields = (peer: string) => '{ nodes { type peer: ' + peer + ' { id state { type } } } ' + pageInfo + ' }';
    const firstLinks = 'relations(first: 5) ' + linkFields('relatedIssue') + ' inverseRelations(first: 5) ' + linkFields('issue');
    for await (const issue of pages(async after => {
      const result = await query<{issues: Connection<IssueWithLinks>}>(
        'query ProjectIssues($project: ID!, $after: String) { issues(first: 25, after: $after, filter: {project: {id: {eq: $project}}}) { nodes { ' +
        'id identifier title description priority state { type } ' + firstLinks + ' } ' + pageInfo + ' } }',
        { project: source.project, after });
      return result.issues;
    })) {
      if (issues.has(issue.id)) continue;
      const relations: {id: string; type: string}[] = [];
      const blockedBy = new Set<string>();
      for (const inverse of [false, true]) {
        const operation = inverse ? 'ProjectBacklinks' : 'ProjectLinks';
        const connection = inverse ? 'inverseRelations' : 'relations';
        const peer = inverse ? 'issue' : 'relatedIssue';
        for await (const link of pages(async after => {
          const result = await query<{issue: {links: Connection<Link>}}>(
            'query ' + operation + '($id: String!, $after: String) { issue(id: $id) { links: ' + connection +
            '(first: 50, after: $after) ' + linkFields(peer) + ' } }',
            { id: issue.id, after });
          return result.issue.links;
        }, issue[connection])) {
          if (!link.peer?.id || !link.peer.state?.type) throw new Error('Missing Linear relationship details for ' + issue.identifier);
          const incomingBlock = inverse && link.type === 'blocks';
          const type = incomingBlock ? 'blockedBy' : inverse && link.type === 'duplicate' ? 'duplicatedBy' : link.type;
          relations.push({type, id: link.peer.id});
          if (incomingBlock && !['completed', 'canceled'].includes(link.peer.state.type)) blockedBy.add(link.peer.id);
        }
      }
      issues.set(issue.id, { id: issue.id, identifier: issue.identifier, title: issue.title, brief: issue.description ?? '',
        priority: issue.priority, state: issue.state.type, blockedBy: [...blockedBy], relations });
    }
    return { goal: goal.name, description: [goal.description, goal.content].filter(Boolean).join('\n\n'), issues: [...issues.values()] };
  }

  async function apply(source: ProjectSource, change: ProjectChange, key: string) {
    if (!key.trim()) throw new Error('Set the Linear project change key');
    // Linear accepts client-generated issue UUIDs. Retrying the same approved creation uses the same UUID.
    const hash = createHash('sha256').update(JSON.stringify([source.project, key])).digest('hex');
    const id = change.kind === 'new'
      ? [hash.slice(0, 8), hash.slice(8, 12), '4' + hash.slice(13, 16), 'a' + hash.slice(17, 20), hash.slice(20, 32)].join('-')
      : change.id;
    const existing = await findIssue(id);
    const matches = (issue: Issue | undefined) => issue?.id === id && issue.project?.id === source.project &&
      change.kind !== 'drop' && issue.title === change.title && (issue.description ?? '') === change.brief;
    if (existing && existing.project?.id !== source.project) throw new Error('Issue is outside this Linear project: ' + id);
    if (change.kind === 'new') {
      // An agreed issue may have moved on since creation; its project-scoped UUID records the original write.
      if (existing) return;
      const teams = [];
      for await (const team of pages(async after => {
        const result = await query<{project: {teams: Connection<{id: string}>}}>(
          'query ProjectTeams($project: String!, $after: String) { project(id: $project) { teams(first: 50, after: $after) { nodes { id } ' + pageInfo + ' } } }',
          { project: source.project, after });
        return result.project.teams;
      })) teams.push(team.id);
      const team = settings.newIssueTeamId ?? (teams.length === 1 ? teams[0] : undefined);
      if (!team || !teams.includes(team)) throw new Error('Set newIssueTeamId to a team in this Linear project');
      const ready = (await states(team)).find(state => state.name === source.state);
      if (!ready) throw new Error('Missing Linear team workflow state: ' + source.state);
      const input = { id, projectId: source.project, teamId: team, stateId: ready.id, title: change.title, description: change.brief };
      try {
        const result = await query<{issueCreate: {success: boolean; issue?: Issue}}>(
          'mutation CreateProjectIssue($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ' + fields + ' } } }', { input });
        if (result.issueCreate.success && matches(result.issueCreate.issue)) return;
      } catch (error) {
        if (matches(await findIssue(id))) return;
        throw error;
      }
      throw new Error('Linear did not confirm the agreed issue creation');
    }
    if (!existing) throw new Error('Missing Linear project issue: ' + id);
    if (change.kind === 'drop' && existing.state.type === 'canceled') return;
    if (['canceled', 'completed'].includes(existing.state.type)) throw new Error('The Linear issue is already closed: ' + id);
    if (matches(existing)) return;
    let input: {stateId: string} | {title: string; description: string};
    if (change.kind === 'drop') {
      const canceled = (await states(existing.team.id)).filter(state => state.type === 'canceled');
      const state = canceled.length === 1 ? canceled[0] : canceled.find(state => /^cancelled$|^canceled$/i.test(state.name));
      if (!state) throw new Error('No unambiguous canceled state on the Linear issue team');
      input = { stateId: state.id };
    } else input = { title: change.title, description: change.brief };
    const result = await query<{issueUpdate: {success: boolean; issue?: Issue}}>(
      'mutation UpdateProjectIssue($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { ' + fields + ' } } }',
      { id, input });
    const changed = result.issueUpdate.issue;
    const confirmed = 'stateId' in input ? changed?.id === id && changed.project?.id === source.project &&
      changed.state.id === input.stateId && changed.state.type === 'canceled' : matches(changed);
    if (!result.issueUpdate.success || !confirmed) throw new Error('Linear did not confirm the agreed project change');
  }

  return {
    project, apply,
    async ready({ project, state }: ProjectSource) {
      type Issue = { id: string; identifier: string; title: string; description: string | null };
      const candidates = [];
      const seen = new Set<string>();
      for await (const issue of pages(async after => {
        const result = await query<{ issues: Connection<Issue> }>(
          'query Ready($project: ID!, $state: String!, $after: String) { issues(first: 50, after: $after, filter: { project: { id: { eq: $project } }, state: { name: { eq: $state } } }) { nodes { id identifier title description } ' + pageInfo + ' } }',
          { project, state, after },
        );
        return result.issues;
      })) {
        if (seen.has(issue.id)) continue;
        seen.add(issue.id);
        const blockers = settings.excludeBlocked === false ? [] : await blockersFor(issue.id);
        const blockedBy = blockers.filter(blocker => !['completed', 'canceled'].includes(blocker.state)).map(blocker => blocker.id);
        candidates.push({ id: issue.id, brief: [issue.identifier + ': ' + issue.title, issue.description].filter(Boolean).join('\n\n'),
          ...(blockers.length && { blockers }), ...(blockedBy.length && { blockedBy }) });

      }
      return candidates;
    },
    async markDelivered(id: string) {
      const configured = await query<{ workflowState: { id: string; type: string } }>(
        'query DeliveryState($id: String!) { workflowState(id: $id) { id type } }', { id: settings.deliveredStateId },
      );
      if (configured.workflowState.id !== settings.deliveredStateId || configured.workflowState.type !== 'completed') {
        throw new Error('The Linear delivery state must belong to the completed category');
      }
      const result = await query<{ issueUpdate: { success: boolean; issue?: { state: { id: string; type: string } } } }>(
        'mutation Delivered($id: String!, $state: String!) { issueUpdate(id: $id, input: { stateId: $state }) { success issue { state { id type } } } }',
        { id, state: settings.deliveredStateId },
      );
      const state = result.issueUpdate.issue?.state;
      if (!result.issueUpdate.success || state?.id !== settings.deliveredStateId || state.type !== 'completed') {
        throw new Error('Linear did not confirm delivery in the configured completed state');
      }
    },
  } satisfies ProjectBindings['tracker'];
}
