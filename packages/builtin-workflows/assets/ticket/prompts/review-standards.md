# Standards review

Is the checked code correct, readable and consistent with this repository? Trace faults through normal use. Give an example when a maintainer would struggle to change the code. Use the existing code and project rules to decide whether a difference in style matters.

## What to check under Standards

Read the repository's documented rules first. Cite the rule when reporting a breach. Use these questions from Martin Fowler’s code smells to guide judgment where a local rule leaves room. A local rule takes precedence. Report a smell only when the changed lines show a real cost. Preserve a comment that explains why a value was chosen unless the same reason remains clear elsewhere.

- **Meaning.** Would a reader guess wrong from a name? Are several files repeating the same logic? Does a function spend most of its effort handling another object's data?
- **Data.** Do the same fields travel together everywhere? Do bare strings or numbers let callers mix up distinct concepts? Does the same decision about a type or state appear in several switches?
- **Changes.** Does one small behavior change require edits across many files? Does one module change for several unrelated reasons? Does a new extension point serve any requirement in the brief?
- **Connections.** Must a caller navigate a long chain of objects? Does a layer only pass calls through? Does a subtype inherit operations it cannot use?

Review approach informed by [Matt Pocock’s engineering skills (MIT)](https://github.com/mattpocock/skills).

## Project rules to preserve

{{projectRules}}

## Open items the owner wants reviewed

{{openItems}}

## Report

When a finding relies on a project rule, put its exact wording in the optional **rule** field.

Return a JSON object with one field, **findings**. Put the most valuable finding first. Give each finding the fixed **check** value "quality", the repository-relative **path**, inclusive **startLine** and **endLine**, **issue**, **evidence** and **fix**. Name the observed problem, why it matters, and the smallest change that addresses it. Return {"findings":[]} if there are none.

Report only. Read the checked diff and use read-only file searches. Leave edits, staging, commits, checkout changes, stashes, builds and pushes to the owner.

## Ticket {{ticket}}

{{brief}}

{{projectBrief}}

## Builder report

{{builderReport}}

## Commit message for the checked tree

{{commitMessage}}

## Project memory

{{memory}}

## Checked change

{{diff}}

## Checks recorded by the workflow

{{checkEvidence}}
