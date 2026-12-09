import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createBriefSessions, type BriefFinish } from '../src/brief-session.js';
import type { ProjectChange } from '../src/project-plan.js';

it('keeps owner choices across reload, and asks again only for a changed proposal', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'owner-plan-'));
  const proposals: ProjectChange[] = [
    { kind: 'revise', id: 'ITEM-2', title: 'Export dates', brief: 'Use local time.', reason: 'The export has a date.', evidence: 'Export sample' },
    { kind: 'drop', id: 'ITEM-3', reason: 'Already covered.', evidence: 'Accepted issue' },
  ];
  const artifactPath = join(cwd, 'plan.json');
  let saved: BriefFinish | undefined;
  let destination: string | undefined;
  const load = async () => ({ proposalDestination: destination, kind: 'plan' as const, title: 'Export plan', cwd, proposals, artifactPath,
    initialArtifact: JSON.stringify(proposals), questions: [], instructions: '' });
  const open = () => createBriefSessions({ directory: cwd, load, turn: async () => {}, finish: async input => { saved = input; } })('test');
  try {
    const session = (await open())!;
    const original = (await session.snapshot()).artifact.revision;
    const accepted = await session.proposal!({ revision: original, index: 1, choice: {decision:'agree'} });
    await expect(session.proposal!({ revision: original, index: 2, choice: {decision:'reject'} })).rejects.toThrow(/changed/i);
    await expect(session.agree({ revision: accepted.artifact.revision, allowOpen:true })).rejects.toThrow(/every proposal/i);
    const complete = await session.proposal!({ revision: accepted.artifact.revision, index: 2, choice: {decision:'reject'} });
    destination = 'the local project plan';
    const enriched = await (await open())!.snapshot();
    expect(enriched.plan?.destination).toBe(destination);
    expect(enriched.plan?.choices).toEqual(complete.plan?.choices);
    const changed = proposals.map((p,i) => i===0 ? {...p,brief:'Use UTC.'} : p);
    await writeFile(artifactPath, JSON.stringify(changed));
    const again = (await open())!;
    const latest = await again.snapshot();
    expect(latest.plan?.choices).toEqual({'2':{decision:'reject'}});
    await expect(again.agree({ revision:complete.artifact.revision })).rejects.toThrow(/changed/i);
    const ready = await again.proposal!({revision:latest.artifact.revision,index:1,choice:{decision:'agree'}});
    await again.agree({revision:ready.artifact.revision});
    expect(saved?.planAnswers).toEqual({'1':{decision:'edit',title:'Export dates',brief:'Use UTC.'},'2':{decision:'reject'}});
  } finally { await rm(cwd,{recursive:true,force:true}); }
});
