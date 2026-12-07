# @obversa/builtin-workflows

`@obversa/builtin-workflows` supplies ready-made teams and two workflows
for improving a workflow file. One proposes a change from a run’s record;
the other scores a change before you keep it.
Use `workflow`, `stage`, `person`, and `briefFromFile` from
`@obversa/runtime` to write your own.

```bash
npm install @obversa/runtime @obversa/builtin-workflows
```

## What you get

- **`writerReviewerPair`, `thresholdPanel`, `featureDelivery`.** The three
  teams as functions, for a program that builds a team from parts, and
  `outcomeFromAgentText`, which reads a reviewer's decision out of its text.
- **Ticket projects.** Build and review ready Linear tickets in separate worktrees. A person approves the exact commit and diff before GitHub checks and merges it. See [Run a ticket project](#run-a-ticket-project).
- **`improveWorkflow`.** Reads the record of a workflow's run and proposes
  one change to the workflow file. A seat from another model family checks
  it, and it applies only when a person says yes.
- **The builders they are made of**, `workflow`, `stage`, `person` and
  `briefFromFile`, come from `@obversa/runtime`. This package ships none of
  them.
- **Seats** come from the engine plugins: `claude(model)`, `codex(model)`,
  `opencode(model, { executable })`.
- **`climbWorkflow`.** Runs a workflow on tuning tasks and held-out tasks,
  with and without a proposed change, and keeps the change only when the
  workflow scores better with it. A person approves a kept change. In
  `auto` mode the numbers alone decide for a change that the `auto` option
  allows: the files, and the settings keys and values, it may change.
  `formatClimbReport` prints the comparison.

Every stage carries a `desc` and a `gate` sentence that reach the reviewers
and the record. A stage that promises a file fails by name when the file
is missing or empty, a command stage passes on its exit code, a reviewer's
decision is the file it writes, and every reviewer must be a different model
family from the writer it reads.

For a whole project, `assets/ticket/project.workflow.ts` passes the project brief to each issue and reviews the remaining work after each landing. One owner session handles proposed plan changes before the next issue starts. [Whole-project setup](https://obversa.ai/docs/packages/builtin-workflows#deliver-a-whole-project)

## Run a ticket project

Run from a Git checkout with Node.js 22.20 or later, the Claude and Codex CLIs signed in and a Git author name and email configured. Install the runner and its engine adapters, prepare Curate, and copy the workflow.

```bash
pnpm add -D @obversa/builtin-workflows @obversa/runtime @obversa/engine-claude-cli @obversa/engine-codex-cli @obversa/engine-jev-api tsx
npm install -g @curatejs/cli
curate setup
cp -R node_modules/@obversa/builtin-workflows/assets/ticket ./ticket-workflow
```

1. **Set the project and its checks.** Replace `PROJECT-ID` in `workflow.ts` with the Linear project UUID and name the ready state, base branch and commands. Replace the example 42 assertion in `acceptance.cjs` with your own check and keep it outside the builder's worktree. The three starter checks are `pnpm typecheck`, `pnpm test` and the saved acceptance script.
2. **Set project rules.** In `obversa.config.ts`, set `projectRules` and `openItems` when prompts use them. An empty `openItems` is valid. With `intake.excludeBlocked` enabled, readiness records Linear blocker states and skips starting blocked tickets. The included connection file uses Curate to read the Git checkout containing the workflow. Set `TYPESAFE_API_KEY` for Curate recall and Jev decisions.
3. **Configure Linear and GitHub.** Set `LINEAR_API_KEY`, `OBVERSA_LINEAR_DELIVERED_STATE_ID`, `OBVERSA_GITHUB_REPO` and `GITHUB_TOKEN` in the operator's environment. The GitHub token also authenticates Git fetch and push. Replace `REQUIRED-CHECK-NAME` with the required check and replace sample App ID `0` with the ID of its publisher. The destination must be protected and allow merge commits.
4. **Validate, then start.** `await validateProject(workflowUrl, settings, workflow)` checks the declaration and related files and calls the binding function. It leaves ticket polling, worktrees and model calls to the run. With `tsx` installed, start or resume with the same command.

```bash
pnpm exec tsx ticket-workflow/run.ts
```

Spec, Standards and Simplify review the checked build. The starter combines findings that ask for the same change. Each combined item keeps the IDs of its source findings in the run record. The verifier checks each item against the code. The reviewers and the person approving the landing see the builder’s report and the matching commit message when available. The approval shows reviewer contradictions and lists notes and rejected findings with reasons and cited lines.

Run `pnpm exec tsx ticket-workflow/run.ts diagram` to see the build and its stop rule. After verification, a clean change goes to the outcome queue, a repair returns to the builder, and a stall opens a discussion. The optional decision examples in `optional-decisions.ts` show how to add model observations.

The optional build `max` caps attempts. Without it, the hard token guard plus the workflow's progress rules can pause a ticket. A provider call already under way can cross the token limit.

Open the discussion for the ticket using the command printed when the run pauses (exit code 75).

```bash
pnpm exec tsx ticket-workflow/run.ts overview
pnpm exec tsx ticket-workflow/run.ts session open TICKET REQUEST_ID
```

The overview lists the delivered change and a join command for each issue waiting for your review. Open any issue in the list. Skipped issues stay pending.

Inside cmux, the discussion opens in its own pane. In another terminal, run the printed join command. Read the builder’s report and check results, then discuss them with Claude. Type one command in the chat to record your decision and close the session.

- **Accept the change** with `/finish approve`.
- **Request a revision** with `/finish send-back` followed by what you want changed.
- **Stop the ticket** with `/finish stop`.

Typing `/finish` on its own shows the choices. Run the project again to act on your answer. Other eligible tickets can proceed while one waits. GitHub confirms the approved commit landed before the tracker marks the ticket delivered. [Ticket delivery setup and recovery](https://obversa.ai/docs/packages/builtin-workflows#ticket-delivery)

## What it does not do

It ships no command and chooses no model. Every seat comes from an engine
plugin you install.

The full pages, with a complete file and its captured output for each team,
are at [obversa.ai/docs/workflows](https://obversa.ai/docs/workflows).
