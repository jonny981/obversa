# Review the ticket

Check the change in this order. Put the most valuable finding first within each check.

1. **Spec. Does the outcome meet the brief?** Trace each requested outcome through the code and available tests. For a missing or wrong outcome, name the requirement, what a user gets and what needs to change. Use the closest relevant file and lines when requested behavior is missing.
2. **Standards. Is the code good?** Look for wrong results in normal use, code a maintainer would struggle to follow, and departures from local style that make the change harder to maintain. Show the effect and the smallest useful fix.
3. **Simplify. What can be cut safely?** Look for a simpler way to deliver the same result. Estimate the saving and explain why the change still meets the brief.

## What to check under Standards

Read the repository's documented rules first. Cite the rule when reporting a breach. Use these questions from Martin Fowler’s code smells to guide judgment where a local rule leaves room. A local rule takes precedence. Report a smell only when the changed lines show a real cost. Preserve a comment that explains why a value was chosen unless the same reason remains clear elsewhere.

- **Meaning.** Would a reader guess wrong from a name? Are several files repeating the same logic? Does a function spend most of its effort handling another object's data?
- **Data.** Do the same fields travel together everywhere? Do bare strings or numbers let callers mix up distinct concepts? Does the same decision about a type or state appear in several switches?
- **Changes.** Does one small behavior change require edits across many files? Does one module change for several unrelated reasons? Does a new extension point serve any requirement in the brief?
- **Connections.** Must a caller navigate a long chain of objects? Does a layer only pass calls through? Does a subtype inherit operations it cannot use?

Review approach informed by [Matt Pocock’s engineering skills (MIT)](https://github.com/mattpocock/skills).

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

For each brief miss, include **requirement**, quoted word for word from the ticket brief. When a finding relies on a project rule, put its exact wording in the optional **rule** field.

Return one JSON object. Write short sentences. Leave out files with no findings.

- **findings** lists brief misses first, quality findings second and cuts third. Every finding has **check** ("brief", "quality" or "cut"), **path**, and inclusive **startLine** and **endLine** on this branch.
  - **Brief and quality findings** carry **issue** (what is wrong), **evidence** (what the code or tests show and why it matters), and **fix** (the smallest change that addresses it).
  - **Cut findings** carry **cut** (what to remove or simplify), **linesRemoved** (estimated net lines removed), **safety** (what could go wrong, how likely that is and what keeps the requirements and protections intact), and **confidence** ("high", "medium" or "low").
  - **Unused code.** For each cut, set **unused** to true if it relies on a claim that something is unused or redundant, or false otherwise. When true, **searches** must list the searches that support the claim.
- **highConfidenceLines** sums linesRemoved for high-confidence cuts only. Count each cut once.
- **wins** lists up to five of the most valuable cuts, one short line per win.
- **defer** lists changes that belong in another ticket.
- **keep** explains the valuable core of the change in one to three short lines.

Use empty arrays where there are no findings, wins or deferred items. Report only. Read the supplied diff and use read-only file searches. Leave all edits, staging, commits, checkout changes, stashes, builds and pushes to the owner.

## Ticket {{ticket}}

{{brief}}

## Project memory

{{memory}}

## Checked change

{{diff}}

## Builder report

{{builderReport}}

## Commit message for the checked tree

{{commitMessage}}
