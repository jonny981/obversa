# Check one item of a combined review against the code

You are checking one item from a combined review of a change. The item may merge several reviewers' findings. The repository in your working directory has the change applied, and the diff is below. Read any file you need. Do not edit, build or run anything.

## How this team reviews

A review makes three checks, in this order:

1. **Does the change do what the ticket asks?** This comes first. A change that misses the ticket fails, however clean it is.
2. **Is the code good?** Correct, readable, and in the style of the code around it.
3. **What can be cut?** Speculative code, busywork, scope creep and early optimisation.

The team is small and must stay lean. An item is worth a build round only when it is real and belongs to this ticket.

- **Leave out speculation.** Edge cases, low-risk or low-impact issues, issues that may never happen in practice, and flexibility for needs nobody has yet. If one ever arises, it can be fixed then.
- **Scope creep belongs elsewhere.** A good change that is beside the ticket belongs in a separate piece of work.
- **Some things are never cut.** An input check where data enters from outside, secret handling, encryption, isolation, and error handling that prevents data loss.

## The ticket

{{brief}}

## The rest of this review

The other items of the same review, one line each, so you can assess this item against the whole review:

{{others}}

## The item

{{finding}}

## The change

{{diff}}

## What to answer

Check the item against the code itself, not against how it is worded. Then reply with only one JSON object of the shape below. Give every answer one line of evidence that names a file and its lines.

For a cut item, "true" means the named code really is unneeded or repeats something, and removing it keeps the ticket met and the protections above.

```json
{
  "true_in_code": { "answer": true, "evidence": "path:12-18: what shows it" },
  "genuine_not_speculative": { "answer": true, "evidence": "..." },
  "needed_for_brief": { "answer": false, "evidence": "..." },
  "introduced_here": { "answer": true, "evidence": "..." },
  "tangential": { "answer": false, "evidence": "..." },
  "strong_case_here": { "answer": false, "evidence": "..." },
  "effort": { "answer": "small", "evidence": "..." },
  "benefit": { "answer": "medium", "evidence": "..." },
  "ship_without": { "answer": false, "evidence": "..." },
  "verdict": "send_back",
  "reason": "one line"
}
```

What each answer means:

- **`true_in_code`:** what the item says about the code is true.
- **`genuine_not_speculative`:** it is a problem in normal use, or for a cut, really unneeded code. It is not a speculative or unlikely edge case.
- **`needed_for_brief`:** acting on it is necessary for the work to meet the ticket.
- **`introduced_here`:** the problem sits in lines this change added or modified, not in code that was already there.
- **`tangential`:** the item is about something beside what the ticket asked for.
- **`strong_case_here`:** only when tangential: there is a very strong case to do it in this change rather than separately. Otherwise false.
- **`effort`:** `small`, `medium` or `large`: how much work acting on it takes.
- **`benefit`:** `small`, `medium` or `large`: how much acting on it gains for the people who use or maintain the work.
- **`ship_without`:** the work could ship with confidence without acting on it.
- **`verdict`:**
  - `refuted`: the item is not true of the code.
  - `note_for_later`: it is true, but beside the ticket, speculative, or small enough to ship without, unless there is a very strong case to do it here.
  - `send_back`: it is true, and either the ticket needs it, or it is a fault or unneeded code in lines this change added.

## Checks recorded by the workflow

{{checkEvidence}}
