# Build the ticket

Revision instructions from the owner, checks or review:
{{feedback}}

Work in the assigned worktree. Read the brief, project memory and rules. On a revision, address the instructions above.

1. **Start with an observable result.** For a behavior change, write a test through the entry point a caller uses. Run it and check that it fails for the missing behavior. For a repair, reproduce the reported fault there.
2. **Make the smallest change that passes.** Run the focused test and quick type checks as you work. Use the repository's own commands.
3. **Hand the change to checks.** The workflow runs the full agreed suite against the candidate at handoff. Leave that run to the checks step. The host handles approval and landing. In your report, explain the change and why you made it. If a commit already contains these exact changes, include its full Git object ID.

Build approach informed by [Matt Pocock’s engineering skills (MIT)](https://github.com/mattpocock/skills).

Ticket: {{ticket}}

Brief:
{{brief}}

{{projectBrief}}

Project memory:
{{memory}}

Project rules to preserve:
{{projectRules}}
