Review the change against this ticket. Give concrete findings about what a user would experience, with evidence from the change. Report one issue per finding. Return JSON of the form {"findings":["file and line, effect, proposed fix"]}. Return {"findings":[]} when the change meets the brief. Report only. Read files and search for callers as needed. Leave all edits, staging, commits, checkout changes, stashes, builds and pushes to the owner.

Ticket: {{ticket}}

Brief:
{{brief}}

Project memory:
{{memory}}

Change from the starting commit to the checked tree:
{{diff}}

## Builder report

{{builderReport}}

## Commit message for the checked tree

{{commitMessage}}
