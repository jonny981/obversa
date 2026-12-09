import { expect, it, vi } from 'vitest';
import { dispatchProjects } from '../src/project-dispatch.js';
import { runProject, type ProjectConfig } from '../src/ticket-project.js';
import type { ProjectSnapshot } from '../src/project-brief.js';

vi.mock('../src/ticket-project.js', () => ({ runProject: vi.fn() }));

it('dispatches the highest priority unblocked issue across projects and rescans after a landing', async () => {
  const built: string[] = [];
  let active = 0;
  const snapshot: ProjectSnapshot = { goal: '', description: '', issues: [
    ['A', 3], ['B', 1], ['C', 2],
  ].map(([id, priority]) => ({ id: String(id), title: String(id), brief: '', state: 'started', priority: Number(priority), blockedBy: [], relations: [] })) };
  vi.mocked(runProject).mockImplementation(async (url, _config, _declaration, dispatch) => {
    const id = String(url);
    if (built.includes(id)) return;
    if (id === 'B' && !built.includes('C')) return { status: 'paused', summary: 'Waiting for C' };
    await dispatch!.admit({id, brief:id}, snapshot);
    expect(++active).toBe(1);
    await new Promise(resolve => setImmediate(resolve));
    built.push(id);
    active--;
    dispatch!.changed();
  });
  const projects = ['A','B','C'].map(id => ({id, workflowUrl:id, config:{} as ProjectConfig, declaration:{}}));
  const results = await dispatchProjects(projects);
  expect(built).toEqual(['C','B','A']);
  expect([...results.keys()].sort()).toEqual(['A','B','C']);
});
