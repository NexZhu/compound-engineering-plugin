# Decision primer — round 2+

Loaded at Phase 2 dispatch only when the current interactive session has already completed at least one review round. Round 1 uses the inline `<prior-decisions>` block in `references/dispatch.md` and does not need this file. The sibling durable review artifact is the complete history; this primer carries only the minimum current matching state that R29/R30 require.

The primer tells each persona what the user already decided, so round N+1 neither re-surfaces rejected findings nor assumes an applied fix landed correctly.

## Rendering

Render one current entry per still-relevant finding identity, grouped by latest disposition rather than repeating every round:

```
<prior-decisions>
Applied — verify landing (N entries):
- {section}: "{title}" ({reviewer}, {confidence})
  Evidence: "{evidence_snippet}"

Rejected — suppress while evidence still matches (M entries):
- {section}: "{title}" — {Skipped | Deferred | Acknowledged | user-settled Withdrawn} because {reason}
  Evidence: "{evidence_snippet}"
</prior-decisions>
```

If later rounds changed the disposition of the same finding identity — normalized section/title plus evidence overlap under the R29/R30 predicate — keep only the latest state. Findings that share a section and title but have materially different evidence remain separate entries. After a complete subsequent synthesis, remove each Applied entry with no matching current finding; retain it across degraded or failed coverage, and let a matching finding follow R30. Remove a rejected entry once materially changed evidence makes it a new concern. The durable sibling artifact retains the complete round-by-round record.

**Every retained entry carries an `Evidence:` line.** Synthesis R29 and R30 use evidence-substring overlap as part of their matching predicate. Use the finding's first evidence quote, truncated to about 120 characters on a word boundary, with internal quotes escaped. Remaining evidence lives in the durable review artifact and is not required in dispatch context.

## Which actions count as rejected

Skip, Defer, and Acknowledge are all **rejected-class** — each signals the user decided the finding wasn't worth actioning this round. (Acknowledge is the no-fix-guard variant: the user saw a finding with no `suggested_fix` and recorded acknowledgement instead of an explicit defer or skip; for suppression that is semantically equivalent to Skip.)

**Withdraw is conditional.** It is the revalidation variant — an earlier decision resolved or contradicted the finding (see "Withdrawing findings the user's earlier answers resolved" in `walkthrough.md`):

- Counts as rejected-class **only** when a user decision retired it — a settled premise (Skip/Defer) or a user-asserted fact.
- An **Apply-triggered Withdraw never does.** Its resolution depends on the staged edit both landing and semantically resolving the finding, which round N+1 re-synthesis checks — not R29. Suppressing it would hide a fix that failed or landed ineffectively.

Applied findings stay on the applied list so round-N+1 personas can verify the fixes landed (see R30 in `synthesis-and-presentation.md`).

## Scope

Cross-session persistence is out of scope. A later review of the same document starts at round 1 with no carried primer, even if prior sessions deferred findings into the document's Open Questions section.
