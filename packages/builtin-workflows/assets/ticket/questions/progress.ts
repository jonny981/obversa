import { defineQuestions } from '@obversa/builtin-workflows';

export default defineQuestions({
  improving: { type: 'noul', question: 'Is another repair round warranted?', levels: {
    true: 'The remaining work is changing or shrinking.', false: 'The same unresolved work persists or the budget is exhausted.',
  }, mode: 'observe', bar: null },
  trend: { type: 'score', question: 'How much progress have the recorded repairs made?',
    levels: ['Stalled.', 'Repeated work remains below the stop limit.', 'The number of open repairs reached a new low.'],
    mode: 'observe', bar: null },
});
