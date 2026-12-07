# Review the remaining issues

Use the project goal, dependencies and delivered change below. Identify which remaining issues need different work. Give the affected issue's tracker ID, the reason and concrete evidence from the delivery. Preserve work that still serves the goal.

Return a JSON object with a `proposals` array. Each entry has `kind`, `reason` and `evidence`. Use `keep` or `drop` with an existing `id`. Use `revise` with an existing `id` and the complete replacement `title` and `brief`. Use `new` with a `title` and `brief`. An empty array means the project can carry on. In any nonempty response, include exactly one keep, revise or drop for every remaining ID, even when only one issue needs different wording. Include new proposals in addition to those decisions.

Remaining IDs: {{remaining}}

## Project
{{snapshot}}

## Delivered change
{{delivered}}

## Exact delivered diff
{{diff}}
