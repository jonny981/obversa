import { defineQuestions } from '@obversa/builtin-workflows';

export default defineQuestions({
  readiness: { type: 'choice', question: 'Can this ticket enter a build round?', levels: {
    start: 'The work is specified and the blockers are resolved.',
    wait: 'The brief or an open dependency prevents a useful start.',
  }, mode: 'observe', bar: null },
});
