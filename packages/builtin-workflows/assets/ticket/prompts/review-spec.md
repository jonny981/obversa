# Spec review

Does the checked outcome meet the ticket brief? Trace each requested behavior through its normal entry point and tests. Find missing, partial or incorrect outcomes. For each miss, identify the requirement and what a user actually gets. When behavior is missing, cite the closest relevant lines. Keep this report focused on requirements.

Review approach informed by [Matt Pocock’s engineering skills (MIT)](https://github.com/mattpocock/skills).

## Project rules to preserve

{{projectRules}}

## Open items the owner wants reviewed

{{openItems}}

## Report

For each brief miss, include **requirement**, quoted word for word from the ticket brief. When a finding relies on a project rule, put its exact wording in the optional **rule** field.

Return a JSON object with one field, **findings**. Put the most valuable finding first. Give each finding the fixed **check** value "brief", the repository-relative **path**, inclusive **startLine** and **endLine**, **issue**, **evidence** and **fix**. Name the observed problem, why it matters, and the smallest change that addresses it. Return {"findings":[]} if there are none.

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
