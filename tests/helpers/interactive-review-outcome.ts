export type DeclaredReviewTransition =
  | "re_render"
  | "continue_final_checks"
  | "continue_review_loop"
  | "stop"
  | "return_to_menu"
  | "synthetic_skip"
  | "non_converged"

export function parseReviewTransitionContract(
  content: string,
  contract: string,
): Map<string, DeclaredReviewTransition> {
  const prefix = `Transition contract (${contract}): `
  const line = content.split("\n").find((candidate) => candidate.startsWith(prefix))
  if (!line) throw new Error(`missing transition contract: ${contract}`)

  const rules = new Map<string, DeclaredReviewTransition>()
  for (const entry of line.slice(prefix.length).split("; ")) {
    const [outcome, transition, extra] = entry.split("=")
    if (!outcome || !transition || extra !== undefined || rules.has(outcome)) {
      throw new Error(`invalid transition contract entry: ${entry}`)
    }
    rules.set(outcome, transition as DeclaredReviewTransition)
  }
  return rules
}
