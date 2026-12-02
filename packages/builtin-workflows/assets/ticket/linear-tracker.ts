import { setTimeout as delay } from 'node:timers/promises';
import type { ProjectBindings } from '@obversa/builtin-workflows';

type Connection<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
const pageInfo = 'pageInfo { hasNextPage endCursor }';

export interface LinearSettings {
  readonly apiKey: string;
  readonly excludeBlocked?: boolean;
  readonly deliveredStateId: string;
}

export function linearTracker(settings: LinearSettings, fetcher: typeof fetch = fetch): ProjectBindings['tracker'] {
  if (!settings.apiKey.trim() || !settings.deliveredStateId.trim()) {
    throw new Error('Set the Linear API key and delivered workflow state ID');
  }

  async function query<T>(query: string, variables: Record<string, string | null>): Promise<T> {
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

  async function* pages<T>(read: (after: string | null) => Promise<Connection<T>>) {
    let cursor: string | null = null;
    const seen = new Set<string>();
    for (;;) {
      const { nodes, pageInfo } = await read(cursor);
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

  return {
    async ready({ project, state }) {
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
    async markDelivered(id) {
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
  };
}
