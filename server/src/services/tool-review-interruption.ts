import { and, asc, eq, gt, lte, sql } from "drizzle-orm";
import { toolActionRequests, toolConnections, toolInvocations, type Db } from "@paperclipai/db";
import { writeToolReviewChange } from "./tool-review-work-notifications.js";

export const STALE_EXECUTION_MS = 10 * 60_000;

// Legacy rows may not have captured the dispatched budget. Prefer the
// immutable invocation receipt; use the connection only for those old rows.
const savedBudget = sql`${toolInvocations.policyExplanation}->'approvedExecutionTimeoutMs'`;
const legacyBudget = sql`${toolConnections.config}->'approvedExecutionTimeoutMs'`;
const budgetMs = sql`case
  when jsonb_typeof(${savedBudget}) = 'number' then (${savedBudget})::numeric
  when jsonb_typeof(${legacyBudget}) = 'number' then (${legacyBudget})::numeric
  else 60000 end`;
const deadline = sql<Date>`greatest(
  ${toolActionRequests.updatedAt} + ${STALE_EXECUTION_MS} * interval '1 millisecond',
  coalesce(${toolInvocations.startedAt}, ${toolActionRequests.updatedAt}) +
    (least(7200000, greatest(1, trunc(${budgetMs}))) + 5000) * interval '1 millisecond'
)`;
const invocationJoin = and(eq(toolInvocations.id, toolActionRequests.invocationId),
  eq(toolInvocations.companyId, toolActionRequests.companyId));
const connectionJoin = and(eq(toolConnections.id, toolInvocations.connectionId),
  eq(toolConnections.companyId, toolInvocations.companyId));
// A SQL expression has no column encoder; bind the timestamp as a string.
const dueBy = (now: Date) => sql`${deadline} <= ${now.toISOString()}::timestamptz`;

export function toolReviewInterruptionService(db: Db, onSettled: (input: {
  actionRequestId: string;
  invocationId: string;
  status: "executed" | "failed";
  errorCode: string | null;
  errorMessage: string | null;
  resultSummary?: string;
}) => Promise<void>) {
  return {
    async next(): Promise<number | null> {
      const [row] = await db.select({ at: deadline.mapWith(value => new Date(value)) }).from(toolActionRequests)
        .innerJoin(toolInvocations, invocationJoin).leftJoin(toolConnections, connectionJoin)
        .where(eq(toolActionRequests.status, "executing")).orderBy(asc(deadline)).limit(1);
      return row ? row.at.getTime() : null;
    },
    async sweep(now = new Date()) {
      const staleAt = new Date(now.getTime() - STALE_EXECUTION_MS);
      let cursor: string | undefined;
      let scanned = 0;
      for (;;) {
        const rows = await db.select({ request: toolActionRequests }).from(toolActionRequests)
          .innerJoin(toolInvocations, invocationJoin).leftJoin(toolConnections, connectionJoin)
          .where(and(
            eq(toolActionRequests.status, "executing"), lte(toolActionRequests.updatedAt, staleAt), dueBy(now),
            cursor ? gt(toolActionRequests.id, cursor) : undefined,
          )).orderBy(asc(toolActionRequests.id)).limit(100);
        for (const { request: row } of rows) {
          const settled = await writeToolReviewChange(db, row.companyId, async tx => {
            const [invocation] = await tx.select().from(toolInvocations)
              .where(eq(toolInvocations.id, row.invocationId)).for("update");
            const [request] = await tx.select().from(toolActionRequests)
              .where(eq(toolActionRequests.id, row.id)).for("update");
            if (!invocation || request?.status !== "executing" ||
              request.updatedAt.getTime() !== row.updatedAt.getTime()) return null;
            const [due] = await tx.select({ id: toolActionRequests.id }).from(toolActionRequests)
              .innerJoin(toolInvocations, invocationJoin).leftJoin(toolConnections, connectionJoin)
              .where(and(eq(toolActionRequests.id, row.id), dueBy(now))).limit(1);
            if (!due) return null;
            const completed = ["succeeded", "failed", "denied", "timed_out", "rate_limited", "cancelled"].includes(invocation.status);
            const status = invocation.status === "succeeded" ? "executed" as const : "failed" as const;
            const errorCode = completed ? invocation.errorCode : "tool_execution_outcome_unknown";
            const errorMessage = completed ? invocation.errorMessage
              : "Execution was interrupted; the external outcome is unknown. Inspect the provider before retrying.";
            if (!completed) {
              await tx.update(toolInvocations).set({ status: "failed", errorCode, errorMessage,
                completedAt: now, updatedAt: now }).where(eq(toolInvocations.id, row.invocationId));
            }
            await tx.update(toolActionRequests).set({ status, resolvedAt: invocation.completedAt ?? now, updatedAt: now })
              .where(eq(toolActionRequests.id, row.id));
            return { actionRequestId: row.id, invocationId: row.invocationId, status,
              errorCode, errorMessage, resultSummary: invocation.resultSummary?.summary };
          });
          if (settled) await onSettled(settled);
        }
        scanned += rows.length;
        if (rows.length < 100) break;
        cursor = rows[rows.length - 1].request.id;
      }
      return { scanned };
    },
  };
}
