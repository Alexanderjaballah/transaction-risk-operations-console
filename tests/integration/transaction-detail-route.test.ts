import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/transactions/[transactionId]/route";
import { prisma } from "@/server/db";
import { readErrorCode, requestWithIdentity } from "../helpers";

function getDetail(transactionId: string) {
  return GET(
    requestWithIdentity(
      `http://localhost/api/transactions/${encodeURIComponent(transactionId)}`,
      "USR-2026-0001",
    ),
    { params: Promise.resolve({ transactionId }) },
  );
}

describe("transaction detail route", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["TRX-2026-41", "trx-2026-000041", "TRX-2026-000041x", "../etc"])(
    "rejects the malformed identifier %s before querying",
    async (transactionId) => {
      const findUnique = vi.spyOn(prisma.transaction, "findUnique");
      const response = await getDetail(transactionId);

      expect(response.status).toBe(400);
      expect(await readErrorCode(response)).toEqual({
        code: "TRANSACTION_ID_INVALID",
        message: "The transaction identifier is invalid.",
      });
      expect(findUnique).not.toHaveBeenCalled();
    },
  );

  it("returns a generic 500 without leaking the error when the lookup fails", async () => {
    vi.spyOn(prisma.transaction, "findUnique").mockRejectedValueOnce(
      new Error("database unavailable"),
    );

    const response = await getDetail("TRX-2026-000041");

    expect(response.status).toBe(500);
    expect(await readErrorCode(response)).toEqual({
      code: "INTERNAL_ERROR",
      message: "The request could not be completed.",
    });
  });
});
