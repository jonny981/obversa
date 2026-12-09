export interface PlanComparison {
  proposalLabels: readonly (string | null)[];
  proposalBefore: readonly ({ title: string; brief: string } | null)[];
}
/** Read saved tracker wording, including requests created before comparison fields were stored. */
export function projectPlanComparison(
  changes: readonly { kind: string }[],
  decisionText: string,
  saved?: PlanComparison
): PlanComparison {
  if (saved) return saved;
  const headings = new Map(
    [...decisionText.matchAll(/^### (\d+)\. (?:Drop|Revise) ([^\n]+)$/gm)].map((match) => [
      Number(match[1]),
      match[2]!,
    ])
  );
  const sections = decisionText.split(/^### (\d+)\. (?:Drop|Revise|Create) [^\n]+$/gm);
  const prior = new Map<number, { title: string; brief: string }>();
  for (let i = 1; i < sections.length; i += 2) {
    const match =
      /^\*\*Current wording\*\*\r?\n\r?\n([^\n]+?)\r?\n\r?\n([\s\S]*?)\r?\n\r?\n(?=\*\*(?:Proposed wording|Reason)\*\*)/m.exec(
        sections[i + 1] ?? ''
      );
    if (match) prior.set(Number(sections[i]), { title: match[1]!, brief: match[2]! });
  }
  const proposalBefore = changes.map((change, i) =>
    change.kind === 'new' ? null : prior.get(i + 1) ?? null
  );
  const proposalLabels = changes.map((change, i) =>
    change.kind === 'new' ? null : headings.get(i + 1) ?? null
  );
  return { proposalBefore, proposalLabels };
}
