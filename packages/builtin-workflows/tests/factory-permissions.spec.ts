import { expect, it } from 'vitest';
import { authorizeFactoryAction, type FactoryAction, type FactoryActionKind } from '../src/factory-permissions.js';

const review = {
  candidate: 'checked-commit', description: 'reviewed-description', approvedCandidate: 'checked-commit',
  approvedDescription: 'reviewed-description', checks: { candidate: 'checked-commit', green: true },
};
const spend = { estimated: 100, runUsed: 100, runLimit: 1000, dayUsed: 900, dayLimit: 1000 };
const branch = { name: 'issues/LAB-1', default: 'main', issue: 'issues/LAB-1' };
function action(kind: FactoryActionKind, fields: Partial<FactoryAction> = {}): FactoryAction {
  return { request: { kind, target: 'LAB-1' }, target: 'LAB-1: Fixture', effect: 'Change the fixture', revision: 'one', ...fields };
}

it('allows ordinary work and stopping without an extra approval', () => {
  for (const kind of ['prepare', 'start', 'retry', 'stop'] as const) {
    expect(authorizeFactoryAction(action(kind, { spend })).status).toBe('allow');
  }
});

it('asks before crossing a token limit and before changing a budget or deleting', () => {
  expect(authorizeFactoryAction(action('prepare', { spend: { ...spend, estimated: 101 } })).status).toBe('ask');
  expect(authorizeFactoryAction(action('retry', { spend: { ...spend, runUsed: 1000 } })).status).toBe('ask');
  expect(authorizeFactoryAction(action('prepare', { spend: { ...spend, estimated: 101 } }), true).status).toBe('allow');
  expect(authorizeFactoryAction(action('budget', { request: { kind: 'budget', target: 'LAB-1', tokens: 2000 } })).status).toBe('ask');
  expect(authorizeFactoryAction(action('budget'), true).status).toBe('deny');
  expect(authorizeFactoryAction(action('delete')).status).toBe('ask');
});

it('allows a push only to the assigned issue branch and refuses a default-branch alias even after Yes', () => {
  expect(authorizeFactoryAction(action('push', { branch })).status).toBe('allow');
  expect(authorizeFactoryAction(action('push', { branch: { name: 'refs/heads/main', default: 'main', issue: 'refs/heads/main' } }), true).status).toBe('deny');
  expect(authorizeFactoryAction(action('push', { branch: { ...branch, issue: 'issues/LAB-2' } })).status).toBe('deny');
});

it('publishes only the exact approved outcome and merges only the same checked green commit', () => {
  expect(authorizeFactoryAction(action('publish', { review, branch })).status).toBe('allow');
  expect(authorizeFactoryAction(action('publish', { branch, review: { ...review, description: 'other' } }), true).status).toBe('deny');
  expect(authorizeFactoryAction(action('merge', { branch, pullRequestOpen: true, review })).status).toBe('ask');
  expect(authorizeFactoryAction(action('merge', { branch, pullRequestOpen: true, review, autoMerge: true })).status).toBe('allow');
  expect(authorizeFactoryAction(action('merge', { branch, pullRequestOpen: true, review: { ...review, checks: { candidate: 'old-commit', green: true } } }), true).status).toBe('deny');
  expect(authorizeFactoryAction(action('merge', { branch, pullRequestOpen: true, review: { ...review, checks: { candidate: 'checked-commit', green: false } }, autoMerge: true }), true).status).toBe('deny');
});

it('limits tracker effects to actual progress, a verified pull request or an agreed plan', () => {
  expect(authorizeFactoryAction(action('tracker', { tracker: 'in-progress', workerStarted: true })).status).toBe('allow');
  expect(authorizeFactoryAction(action('tracker', { tracker: 'link-pr' })).status).toBe('deny');
  expect(authorizeFactoryAction(action('tracker', { tracker: 'link-pr', review, branch, pullRequestOpen: true })).status).toBe('allow');
  expect(authorizeFactoryAction(action('tracker', { tracker: 'agreed-plan' })).status).toBe('deny');
  expect(authorizeFactoryAction(action('tracker', { tracker: 'agreed-plan', planAgreed: true })).status).toBe('allow');
});
