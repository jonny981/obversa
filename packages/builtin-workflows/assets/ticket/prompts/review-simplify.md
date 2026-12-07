# Simplify review

Find the smallest change that still meets the brief and protects its users. Rank safe cuts by the value they give the owner. A line count sizes the cut. Explain the benefit separately.

## Where to look for cuts

- **Speculation.** Remove branches, options and layers built for a future the brief does not require. For a rare failure, weigh its effect in normal use and whether a log or an existing check already covers it.
- **Busywork.** Find tests that only repeat a mock's answer, comments that repeat the code and docs that add no information. Check whether the type system already guarantees a result.
- **Extra scope.** Identify cleanup, formatting and unrelated changes that make this ticket harder to review.
- **Early optimization.** Look for complexity added for speed without measurements that justify it.

Keep input checks where data enters from outside. Keep secret handling, encryption, tenant and app isolation, and error handling that prevents data loss or credential leaks. If a simpler safeguard would work, name the threat it still covers and any protection that it would lose.

Before calling something unused or redundant, search the branch under review across source, tools and tests. Record the exact searches, where you looked and what you found. Leave an unverified guess out of the cuts.

## Project rules to preserve

{{projectRules}}

## Open items the owner wants reviewed

{{openItems}}

## Report

When a finding relies on a project rule, put its exact wording in the optional **rule** field.

Return one JSON object. Write short sentences. Leave out files with no useful cut.

- **findings** lists cuts in order of value. Each carries **check** set to "cut", the repository-relative **path**, inclusive **startLine** and **endLine**, and **cut** (one line saying what to remove or simplify).
- **Size and safety.** Each finding also carries **linesRemoved** (estimated net lines removed), **safety** (what could go wrong in normal use, how likely it is and what keeps requirements and protections intact), and **confidence** ("high", "medium" or "low").
- **Unused code.** Each finding sets **unused** to true if it relies on a claim that something is unused or redundant. Otherwise set it to false. When true, list your searches and results in **searches**.
- **highConfidenceLines** sums linesRemoved for high-confidence cuts. Count each cut once.
- **wins** lists the five biggest wins or fewer, one line each.
- **defer** lists changes that belong in another ticket.
- **keep** explains the valuable core of this change in one to three lines.

Use empty arrays where there are no cuts, wins or deferred items.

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
