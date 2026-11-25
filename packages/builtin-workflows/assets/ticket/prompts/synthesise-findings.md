# Combine one review's findings into one list

Three reviewers have each reviewed the same change and sent back findings. You turn their findings into one list for the next step. Do not edit, build or run anything. You may read files in your working directory to understand a finding.

The review checks, in order:

1. **Brief:** does the change do what the ticket asks?
2. **Quality:** is the code correct, readable, and in the style of the code around it?
3. **Cut:** what can be removed or simplified?

## The ticket

{{brief}}

## The findings

Each finding has an `id`, the `check` it belongs to, and the reviewer's own fields.

{{findings}}

## What to do

- **Merge findings that ask for the same change.** Two findings ask for the same change when acting on one would also settle the other: the same problem in the same code, even when worded differently or proposing slightly different fixes. Keep the clearest wording, and keep the evidence, file and lines from every finding you merge.
- **Do not merge findings that only touch the same lines for different reasons.** They stay separate items.
- **Name contradictions.** When one finding asks for something another asks to remove or undo, for example one asks to add a check and another asks to cut it, keep both as separate items. List each in the other's `contradicts`.
- **Order the list:** brief items first, then quality, then cuts.
- **Never drop a finding,** and never reword one so that its point is lost. Every input `id` must appear in exactly one item's `sources`. A list that leaves out an `id` is rejected.

## What to return

Return only one JSON object of this shape:

```json
{
  "items": [
    {
      "sources": ["F2", "F5"],
      "check": "brief",
      "title": "one line: what is wrong and where",
      "path": "src/file.ts",
      "startLine": 10,
      "endLine": 24,
      "issue": "the problem, in the clearest words from the sources",
      "evidence": "the strongest evidence from every source, with files and lines",
      "fix": "the smallest change that settles it",
      "contradicts": []
    }
  ]
}
```

For a cut item, `issue` says what to cut and why it is safe, and `fix` says what to remove. `contradicts` lists the `id`s of the sources of the items this one contradicts.
