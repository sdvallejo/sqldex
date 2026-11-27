import { taintedReads } from "../shared/null-guard.ts";
import { originClause } from "../shared/taint.ts";
import type { Rule } from "../rule.ts";

export const nullableVariableInConcat: Rule = {
  id: "routine/nullable-variable-in-concat",
  group: "routine",
  severity: "warn",
  scope: "routine",
  docs: `A nullable column reaching a \`CONCAT\` through a variable.

**\`CONCAT\` spreads a NULL rather than skipping it.** One NULL argument and the *whole string* is
NULL — not that argument missing from it, the entire result gone — which is how an error message, a
log line, a key, or a whole \`PREPARE\`d statement turns into nothing at all, with no error anywhere.
\`CONCAT_WS\` skips NULLs, and is not reported.

The taint is the one \`routine/nullable-into-arithmetic\` uses, computed once and shared: a variable is
suspect where a \`SELECT … INTO\` filled it, by position, from a column the **catalog** says is
nullable, or where \`SET v = (SELECT …)\` or an aggregate slot of a \`SELECT … INTO\` filled it from an
aggregate other than \`COUNT\` or a search rather than a key lookup, either one NULL over no rows. A
plain \`SELECT col INTO v\` that matches nothing leaves \`v\` **unchanged**, not NULL, so that shape
alone is never a source. That is what separates this from guessing about variables — nothing in the
file itself knows that \`SELECT closed_at INTO v_closed\` may have left a variable holding nothing. The
same taint reaching a negated comparison is \`routine/nullable-variable-in-predicate\`.

What it deliberately leaves alone:

  - **A read already wrapped** in \`COALESCE\` or \`IFNULL\`, and the innermost wrapper is the one
    that counts: \`CONCAT('x', COALESCE(v, ''))\` is the fix, not the defect.
  - **A statement that asks about the NULL itself.** One \`IS NULL\` or \`IS NOT NULL\` about the
    variable anywhere in the statement is taken as somebody having thought about it.
  - **An \`IF\` arm that is only reached after asking.** Inside \`IF v IS NOT NULL THEN … END IF\`,
    and in every arm after an \`ELSEIF v IS NULL THEN\` that did not run, the code already knows. The
    convention is the statement one, widened to the \`IF\` chain around the statement, and it costs
    the same thing: an arm that asked and got *yes* — \`IF v IS NULL THEN … CONCAT('x', v)\` — is left
    alone too, because telling which arm knows which answer is a parse this backend does not do, and
    being wrong about it would mean arguing with the author's own guard.
  - **A variable whose every source is followed by a NULL check that leaves.** \`SET v = (SELECT …)\`
    and then, in the same block and before anything reads \`v\`, \`IF v IS NULL THEN SIGNAL …; END IF\`:
    the only way past that line with a NULL in \`v\` was through an arm that did not return, so no read
    below it, however far or however deep, can see one. The arm has to end in \`SIGNAL\`, \`RESIGNAL\`,
    \`RETURN\`, or a \`LEAVE\` of the routine's outermost block label — \`ITERATE\`, or a \`LEAVE\` of an
    inner loop, only leaves the loop, and \`v\` can still be NULL after it. The condition has to hold for
    every NULL: \`v IS NULL OR …\` does, \`v IS NULL AND …\` does not. Where the routine declares a
    \`CONTINUE\` handler that catches the \`SIGNAL\` (for \`SQLEXCEPTION\`, or for the same
    \`SQLSTATE\`), execution resumes right after it, so that \`SIGNAL\` leaves nothing and the check
    does not count. A second source of \`v\` that no such check follows keeps it tainted.
    In a \`SELECT … INTO\` with no \`GROUP BY\`, a leaving check on *another* aggregate of the same
    statement — \`JSON_ARRAYAGG\` included — proves a row was found, which clears the no-rows taint of
    every aggregate in it; it never clears a nullable column, which no row count rules out.

**A self-reset clears it too.** \`SET v = COALESCE(v, 0)\` — or \`IFNULL\`, with a number or a string
as the only fallback — in the block of each fill, right after it and before anything reads \`v\`, is
the same guarantee as a leaving check. A \`NULL\` or non-literal fallback, a reset inside an \`IF\`
arm, or the \`SET\` clause of an \`UPDATE\` (which writes a column) is not.

**What it does not model**, and this it shares with the arithmetic rule: any other later assignment,
even from a source that cannot be NULL, does not clear the taint. That needs flow analysis this backend does not
do, and the exchange is worth naming — it can be wrong about a variable that was tainted and then
fixed, and in return it is never wrong about what tainted it.

**A no-rows source is reported once, not at every read.** Every later read of such a variable
names the same aggregate or the same search, and the fix is inside it — a \`COALESCE(SUM(…), 0)\`, or
a \`WHERE\` that pins a key — which clears every read at once. So only the first read, in the order
the routine is written, is reported. A nullable column has no single place to fix, since it stays
nullable wherever it is read, so that source is still reported at every read.`,

  check(ctx) {
    // Only the no-rows source is deduplicated: see the doc paragraph above.
    const reportedEmpty = new Set<string>();
    for (const { token, origin, wrapper } of taintedReads(ctx)) {
      if (wrapper !== "concat") continue;
      if (origin.kind === "empty") {
        const name = ctx.dialect.foldIdentifier(token.v, false);
        if (reportedEmpty.has(name)) continue;
        reportedEmpty.add(name);
      }
      ctx.report(token, `${originClause(token.v, origin)}; one NULL argument makes the whole CONCAT NULL`);
    }
  },
};
