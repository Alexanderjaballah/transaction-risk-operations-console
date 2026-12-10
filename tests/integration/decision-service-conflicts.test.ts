import {
  ApprovalAction,
  ApprovalStatus,
  AuditOutcome,
  Prisma,
  Role,
  TransactionStatus,
} from "@prisma/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createApprovalRequest } from "@/server/approvals/approval-service";
import { prisma } from "@/server/db";
import { executeDecision } from "@/server/transactions/decision-service";

vi.mock("@/server/approvals/approval-service", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/server/approvals/approval-service")>();

  return {
    ...actual,
    createApprovalRequest: vi.fn(actual.createApprovalRequest),
  };
});

const operationsId = "USR-2026-0002";
const directDecisionId = "TRX-2026-000041";
const highValueId = "TRX-2026-000042";

function duplicateApprovalError() {
  return new Prisma.PrismaClientKnownRequestError(
    "Unique constraint failed on the fields: (`activeTransactionId`)",
    { code: "P2002", clientVersion: Prisma.prismaVersion.client },
  );
}

async function operationsUser() {
  return prisma.user.findUniqueOrThrow({ where: { id: operationsId } });
}

async function createPendingRequest(
  transactionId: string,
  activeTransactionId: string | null,
) {
  return prisma.approvalRequest.create({
    data: {
      id: `APR-TEST-${transactionId}`,
      transactionId,
      requestedAction: ApprovalAction.APPROVE,
      requestedTargetState: TransactionStatus.APPROVED,
      requestedById: operationsId,
      requestedByName: "Olivia Operations",
      requestedByRole: Role.OPERATIONS,
      requestReason: "Competing approval request.",
      status: ApprovalStatus.PENDING,
      activeTransactionId,
    },
  });
}

// Restoring a spy on a Prisma model delegate leaves the method undefined, so
// delegate spies only use one-shot mocks and fall through to the real client.
afterEach(() => {
  vi.clearAllMocks();
});

describe("executeDecision state conflicts", () => {
  it("returns a state conflict when the guarded update matches no rows", async () => {
    // A pending request without activeTransactionId slips past the lookup
    // but still blocks the guarded updateMany.
    await createPendingRequest(directDecisionId, null);

    const result = await executeDecision(await operationsUser(), directDecisionId, {
      action: "APPROVE",
      reason: "Customer confirmed the purchase.",
    });

    expect(result).toEqual({
      ok: false,
      status: 409,
      code: "TRANSACTION_STATE_CONFLICT",
      message: "The transaction state changed before this decision.",
    });
    await expect(
      prisma.transaction.findUniqueOrThrow({ where: { id: directDecisionId } }),
    ).resolves.toMatchObject({ status: TransactionStatus.FLAGGED });
    await expect(
      prisma.auditEvent.findFirstOrThrow({
        where: { resourceId: directDecisionId },
        orderBy: { createdAt: "desc" },
      }),
    ).resolves.toMatchObject({
      action: "APPROVE",
      resourceType: "TRANSACTION",
      previousState: TransactionStatus.FLAGGED,
      newState: TransactionStatus.FLAGGED,
      reason: "Customer confirmed the purchase.",
      outcome: AuditOutcome.DENIED,
    });
  });
});

describe("executeDecision duplicate approval race", () => {
  it("maps a unique-constraint race to APPROVAL_ALREADY_PENDING and audits the winning request", async () => {
    // Simulates a concurrent request that committed after this decision's
    // pending-request check: it is only visible to the post-failure lookup.
    const competing = await createPendingRequest(highValueId, null);
    vi.mocked(createApprovalRequest).mockRejectedValueOnce(
      duplicateApprovalError(),
    );
    const findActive = vi
      .spyOn(prisma.approvalRequest, "findUnique")
      .mockResolvedValueOnce(competing);

    const result = await executeDecision(await operationsUser(), highValueId, {
      action: "REJECT",
      reason: "  Card reported stolen.  ",
    });

    expect(createApprovalRequest).toHaveBeenCalledTimes(1);
    expect(findActive).toHaveBeenCalledWith({
      where: { activeTransactionId: highValueId },
    });
    expect(result).toEqual({
      ok: false,
      status: 409,
      code: "APPROVAL_ALREADY_PENDING",
      message: "This transaction already has a pending approval request.",
    });
    await expect(
      prisma.auditEvent.findMany({ where: { resourceId: competing.id } }),
    ).resolves.toEqual([
      expect.objectContaining({
        action: "REJECT",
        resourceType: "APPROVAL_REQUEST",
        previousState: TransactionStatus.FLAGGED,
        newState: TransactionStatus.FLAGGED,
        reason: "Card reported stolen.",
        outcome: AuditOutcome.DENIED,
      }),
    ]);
  });

  it("audits against the transaction ID when the winning request is no longer active", async () => {
    vi.mocked(createApprovalRequest).mockRejectedValueOnce(
      duplicateApprovalError(),
    );

    const result = await executeDecision(await operationsUser(), highValueId, {
      action: "APPROVE",
      reason: "Customer confirmed the purchase.",
    });

    expect(createApprovalRequest).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 409, code: "APPROVAL_ALREADY_PENDING" });
    await expect(
      prisma.transaction.findUniqueOrThrow({ where: { id: highValueId } }),
    ).resolves.toMatchObject({ status: TransactionStatus.FLAGGED });
    await expect(
      prisma.auditEvent.findMany({ where: { resourceId: highValueId } }),
    ).resolves.toEqual([
      expect.objectContaining({
        action: "APPROVE",
        resourceType: "APPROVAL_REQUEST",
        reason: "Customer confirmed the purchase.",
        outcome: AuditOutcome.DENIED,
      }),
    ]);
  });

  it("still returns the conflict when the denial audit cannot be written", async () => {
    vi.mocked(createApprovalRequest).mockRejectedValueOnce(
      duplicateApprovalError(),
    );
    vi.spyOn(prisma.auditEvent, "create").mockRejectedValueOnce(
      new Error("audit store unavailable"),
    );
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    onTestFinished(() => consoleError.mockRestore());

    const result = await executeDecision(await operationsUser(), highValueId, {
      action: "APPROVE",
      reason: "Customer confirmed the purchase.",
    });

    expect(result).toMatchObject({ status: 409, code: "APPROVAL_ALREADY_PENDING" });
    expect(consoleError).toHaveBeenCalledWith(
      "Duplicate approval denial audit event could not be recorded.",
    );
  });

  it("rethrows errors that are not unique-constraint races", async () => {
    const failure = new Prisma.PrismaClientKnownRequestError("Record not found", {
      code: "P2025",
      clientVersion: Prisma.prismaVersion.client,
    });
    vi.mocked(createApprovalRequest).mockRejectedValueOnce(failure);

    await expect(
      executeDecision(await operationsUser(), highValueId, {
        action: "APPROVE",
        reason: "Customer confirmed the purchase.",
      }),
    ).rejects.toBe(failure);
  });
});
