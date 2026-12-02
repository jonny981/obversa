import { defineQuestions } from '@obversa/builtin-workflows';

export default defineQuestions({
  nextStep: { type: 'choice', question: 'Where should this checked change go next?', levels: {
    send_back: 'A check failed or a verified issue needs another repair.',
    seek_approval: 'The checked change is ready for human approval.',
  }, mode: 'observe', bar: null },
  hasContradictions: { type: 'noul', question: 'Do any verified sources request incompatible changes?', levels: {
    true: 'Following one source would undo a change another requests.', false: 'The sources can all be satisfied together.',
  }, mode: 'observe', bar: null },
});
