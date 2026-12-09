# Review the remaining issues

Use the project goal, dependencies and delivered change below. Identify which remaining issues need different work. Give the affected issue's tracker ID, the reason and concrete evidence from the delivery. Preserve work that still serves the goal.

Leave routine implementation choices to the issue doing the work. Propose a change to the remaining plan when the delivery shows a major design or public contract choice, a security decision or risk, or a substantial compromise that changes the work. If the existing plan still serves the goal, return an empty proposals array. The owner decides which proposed changes to write.

Return a JSON object with a `proposals` array. Each entry has `kind`, `reason` and `evidence`. Use `keep` or `drop` with an existing `id`. Use `revise` with an existing `id` and the complete replacement `title` and `brief`. Use `new` with a `title` and `brief`. An empty array means the project can carry on. In any nonempty response, include exactly one keep, revise or drop for every remaining ID, even when only one issue needs different wording. Include new proposals in addition to those decisions.

Remaining IDs: {{remaining}}

## Project
{{snapshot}}

## Delivered change
{{delivered}}

## Exact delivered diff
{{diff}}
