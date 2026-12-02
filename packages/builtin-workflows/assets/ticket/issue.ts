import { dag, type IssueComposition } from '@obversa/builtin-workflows';

/** Every required check and verified repair finishes before the outcome is queued. */
const issue: IssueComposition = ({ build, queueOutcome }) => dag(build, queueOutcome);
export default issue;
