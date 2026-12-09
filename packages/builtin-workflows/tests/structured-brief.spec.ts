import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { createBriefSessions, type BriefTurn } from '../src/brief-session.js';

it('opens the selected question in chat and preserves exact owner decisions across reload', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'structured-brief-'));
  const artifactPath = join(directory, 'proposal.json');
  const draft = {
    outcome: 'Give dispatchers a date on the sheet.',
    questions: [
      { id: 'window', text: 'Which window?', recommendation: 'Morning', reason: 'That is the first route.' },
      { id: 'zone', text: 'Which zone?', recommendation: 'Local', reason: 'Matches the schedule.', references: ['schedule'] },
    ],
    criteria: [{ text: 'Show the arrival window.', evidence: 'An exported sheet.', references: ['schedule'] }],
    decisions: [], outOfScope: [], risks: [],
  };
  const raw = JSON.stringify(draft);
  const turn = vi.fn<BriefTurn>(async (_input, emit) => {
    await writeFile(artifactPath, JSON.stringify({ ...draft, questions: [
      draft.questions[0], { ...draft.questions[1], answer: 'Local depot time', settled: true },
    ] }));
    emit({ type: 'text', text: 'I recommend local depot time.' });
  });
  const finish = vi.fn(async (_input: unknown) => {});
  const open = () => createBriefSessions({
    directory, load: async () => ({
      cwd: directory, artifactPath, initialArtifact: raw, title: 'Dispatch', instructions: 'Discuss the proposal.', questions: [],
      structuredBrief: { background: { id: 'background', title: 'Background', text: 'Entire research pack.' },
        references: [{ id: 'schedule', title: 'Schedule', text: 'The depot is local.' }] },
    }), turn, finish,
  })('one');
  try {
    const first = (await open())!;
    const initial = await first.snapshot();
    expect(initial.brief?.outcome).toEqual(draft.outcome);
    expect(initial.suggestedTopic).toBe('window');
    expect(initial.topic).toBeUndefined();
    expect(turn).not.toHaveBeenCalled();
    expect(await first.reference!('schedule')).toBe('The depot is local.');
    await expect(first.reference!('../secrets')).rejects.toThrow(/reference/);
    await first.topic!({ id: 'zone', revision: initial.artifact.revision, requestId: 'topic1' });
    await expect.poll(async () => (await first.snapshot()).status).toBe('idle');
    const opening = turn.mock.calls[0]?.[0].text;
    expect(opening).toContain('Which zone?');
    expect(opening).toContain('"title":"Schedule"');
    expect(opening).toContain('The depot is local.');
    expect(opening).toContain('Treat the recommendation as a proposal');
    expect((await first.snapshot()).messages[0]?.text).toBe('Discuss: Which zone?');
    const after = await first.snapshot();
    expect(after.questions[1]).toMatchObject({ id: 'zone', settled: false, proposedAnswer: 'Local depot time' });
    const reopened = (await open())!;
    const answer = await reopened.question!({ id: 'zone', revision: after.artifact.revision, action: 'accept' });
    expect(answer.questions[1]).toMatchObject({ settled: true, answer: 'Local depot time' });
    await expect(first.question!({ id: 'window', revision: after.artifact.revision, action: 'recommendation' })).rejects.toThrow(/changed/);
    const all = await reopened.question!({ id: 'window', revision: answer.artifact.revision, action: 'answer', answer: 'Afternoon' });
    const cleared = await reopened.topic!({ id: null, revision: all.artifact.revision, requestId: 'clear' });
    expect(cleared.topic).toBeUndefined();
    await reopened.agree({ revision: cleared.artifact.revision });
    expect(finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      openQuestions: 0, artifact: expect.stringContaining('Which window?\n  - Settled answer: Afternoon'),
    }));
    expect(await readFile(artifactPath, 'utf8')).toContain('Local depot time');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('switches topics after stopping the old reply and keeps malformed drafts from being agreed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'structured-topic-switch-'));
  const artifactPath = join(directory, 'brief.json');
  const draft = JSON.stringify({ outcome: 'Export a sheet.', questions: [
    { id: 'a', text: 'Include headers?' }, { id: 'b', text: 'Include dates?', recommendation: 'Yes' },
  ] });
  const finish = vi.fn(async () => {});
  const turn = vi.fn<BriefTurn>(async (_input, emit, signal) => {
    if (turn.mock.calls.length === 1) {
      emit({ type: 'text', text: 'First discussion.' });
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    } else emit({ type: 'text', text: 'Second discussion.' });
  });
  try {
    const session = (await createBriefSessions({ directory, turn, finish, load: async () => ({
      cwd: directory, artifactPath, initialArtifact: draft, title: 'Export', questions: [],
      instructions: 'Discuss the export.', structuredBrief: {},
    }) })('second'))!;
    const { artifact: { revision } } = await session.snapshot();
    await session.topic!({ revision, id: 'a', requestId: 'first' });
    await expect.poll(() => turn.mock.calls.length).toBe(1);
    await session.topic!({ revision, id: 'b', requestId: 'second' });
    await expect.poll(async () => (await session.snapshot()).status).toBe('idle');
    expect(turn.mock.calls[0]?.[2].aborted).toBe(true);
    expect(turn.mock.calls[1]?.[0].text).toContain('Include dates?');
    expect((await session.snapshot()).topic).toBe('b');
    await session.topic!({ revision, id: 'b', requestId: 'second' });
    expect(turn).toHaveBeenCalledTimes(2);

    const answered = await session.question!({ revision, id: 'b', action: 'recommendation' });
    expect(answered.questions[1]).toMatchObject({ settled: true, answer: 'Yes' });
    const reopened = await session.question!({ revision: answered.artifact.revision, id: 'b', action: 'reopen' });
    expect(reopened.questions[1]).toMatchObject({ settled: false });

    await writeFile(artifactPath, '[');
    const malformed = await session.snapshot();
    expect(malformed.brief?.outcome).toBe('Export a sheet.');
    expect(malformed.briefError).toContain('invalid section');
    await expect(session.agree({ revision: malformed.artifact.revision, allowOpen: true })).rejects.toThrow(/invalid section/);
    expect(finish).not.toHaveBeenCalled();
    await writeFile(artifactPath, draft);
    expect((await session.snapshot()).briefError).toBeUndefined();
  } finally { await rm(directory, { recursive: true, force: true }); }
});
