import { taintedReads } from "../shared/null-guard.ts";
import { originClause } from "../shared/taint.ts";
import { kw } from "../../syntax/fast/tok.ts";
import type { Token } from "../../syntax/types.ts";
import type { Rule } from "../rule.ts";

/**
 * The comparisons where a NULL answers the opposite of what the person reading it would.
 *
 * **Only the negated ones, and that is the whole of the argument.** `v = 'A'` coming out false for a
 * NULL agrees with every reader: it is not 'A'. `v != 'A'` is where the two part company — a NULL is
 * not 'A' by any reading a person gives that line, and MySQL still says no. Reporting `=` as well
 * meant reporting the ordinary shape of every procedure in the repo; this is the shape where the
 * code says one thing and the engine does another.
 */
const NEGATIONS: ReadonlySet<string> = new Set(["!=", "<>"]);

/** The same, written as words, each of which arrives after a `NOT`. */
const NEGATED_WORDS: ReadonlySet<string> = new Set(["IN", "LIKE", "BETWEEN", "REGEXP", "RLIKE"]);

/** Is this read an operand of a negated comparison, on either side of it? */
function negated(tokens: readonly Token[], idx: number): string | undefined {
  for (const at of [idx - 1, idx + 1] as const) {
    const t = tokens[at];
    if (t?.t === "punct" && NEGATIONS.has(t.v)) return t.v;
  }
  // `v NOT IN (…)`, `v NOT LIKE …`, `v NOT BETWEEN a AND b`.
  const word = tokens[idx + 2];
  if (kw(tokens[idx + 1], "NOT") && word?.t === "id" && NEGATED_WORDS.has(word.v.toUpperCase())) {
    return `NOT ${word.v.toUpperCase()}`;
  }
  return undefined;
}

export const nullableVariableInPredicate: Rule = {
  id: "routine/nullable-variable-in-predicate",
  group: "routine",
  severity: "warn",
  scope: "routine",
  docs: `A nullable column reaching a **negated** comparison through a variable.

The third place a taint from \`SELECT col INTO v\` escapes, after arithmetic: **a NULL is not
"different from" anything, and MySQL still says no.** This is the whole reason the rule looks at
\`!=\` and not at \`=\`: \`v = 'A'\` coming out false for a NULL agrees with every reader — it is not
'A'. \`v != 'A'\` is where the code and the engine part company, because a NULL is not 'A' by any
reading a person gives that line, and the comparison is still unknown, and unknown reads as false.
\`IF v != 'A' THEN raise\` does not raise; \`WHERE t.c != v\` returns nothing. \`NOT IN\`, \`NOT LIKE\`,
\`NOT BETWEEN\` and \`NOT REGEXP\` are the same comparison spelled with a word.

The taint is the one \`routine/nullable-into-arithmetic\` uses, computed once and shared: a variable is
suspect where a \`SELECT … INTO\` filled it, by position, from a column the **catalog** says is
nullable, or where \`SET v = (SELECT …)\` or an aggregate slot of a \`SELECT … INTO\` filled it from an
aggregate other than \`COUNT\` or a search rather than a key lookup, either one NULL over no rows. A
plain \`SELECT col INTO v\` that matches nothing leaves \`v\` **unchanged**, not NULL, so that shape
alone is never a source. That is what separates this from guessing about variables — nothing in the
file itself knows that \`SELECT closed_at INTO v_closed\` may have left a variable holding nothing. The
same taint reaching a \`CONCAT\` is \`routine/nullable-variable-in-concat\`.

What it deliberately leaves alone:

  - **A statement that asks about the NULL itself.** \`IF v IS NOT NULL AND v != x THEN\` and
    \`… WHERE t.c != v OR v IS NULL\` are both somebody who thought about this, and one \`IS NULL\`
    anywhere in the statement is taken as having handled it. Deciding whether a particular \`OR\`
    covers a particular \`AND\` is a parse this backend does not do, and being wrong about it would
    mean arguing with the author's own guard.
  - **An \`IF\` arm that is only reached after asking.** Inside \`IF v IS NOT NULL THEN … END IF\`,
    and in every arm after an \`ELSEIF v IS NULL THEN\` that did not run, the code already knows. The
    convention is the statement one, widened to the \`IF\` chain around the statement, and it costs
    the same thing: an arm that asked and got *yes* — \`IF v IS NULL THEN … v != x\` — is left alone
    too, because telling which arm knows which answer is the parse this backend does not do.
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
  - **\`<=>\`**, the NULL-safe equality, which is the operator that exists for exactly this.
  - **A read already wrapped** in \`COALESCE\` or \`IFNULL\`.
  - **\`=\`, \`<\`, \`>\` and the rest**, where unknown-reads-as-false is the same answer the person
    reading the line would give.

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
    for (const { token, index, origin } of taintedReads(ctx)) {
      const how = negated(ctx.tokens, index);
      if (!how) continue;
      if (origin.kind === "empty") {
        const name = ctx.dialect.foldIdentifier(token.v, false);
        if (reportedEmpty.has(name)) continue;
        reportedEmpty.add(name);
      }
      ctx.report(
        token,
        `${originClause(token.v, origin)}, and a NULL is not "${how}" anything: ` +
          "MySQL answers unknown, which reads as false",
      );
    }
  },
};
