import { describe, expect, it } from "vitest";
import { FakeEscrow } from "@/escrow/fake";
import type { EscrowRoles } from "@/escrow/port";
import { txHashOf } from "@/lib/tx";

const roles: EscrowRoles = {
  funder: "G_FUNDER",
  platformAdmin: "G_ADMIN",
  platformOps: "G_OPS",
  disputeResolver: "G_DR",
};

async function deployed(e: FakeEscrow): Promise<string> {
  const d = await e.buildDeploy({
    engagementId: "c1",
    title: "t",
    description: "d",
    roles,
    signer: roles.funder,
    closeMilestone: { description: "close", amount: "0.0000001" },
  });
  const r = await e.submit(d.unsignedXdr);
  return r.contractId as string;
}

/** A funded escrow with one milestone per receiver, delivered and approved. */
async function approved(e: FakeEscrow, receivers: string[]): Promise<string> {
  const contractId = await deployed(e);
  await e.submit((await e.buildFund(contractId, roles.funder, "100", e.rolesOf(contractId))).unsignedXdr);
  await e.appendMilestones(contractId, receivers.map((receiver, i) => ({ description: `s${i + 1} url`, amount: "10", receiver })), e.rolesOf(contractId));
  await e.markDelivered(contractId, receivers.map((_, i) => ({ index: i + 1, evidence: `https://x.com/i/status/${i + 1}` })));
  await e.approveMilestones(contractId, receivers.map((_, i) => i + 1));
  return contractId;
}

const release = async (e: FakeEscrow, contractId: string, index: number) => {
  const [u] = await e.buildRelease(contractId, roles.funder, [index]);
  return e.submit(u!.unsignedXdr);
};
const dispute = async (e: FakeEscrow, contractId: string, signer: string, index: number) => {
  const [u] = await e.buildDispute(contractId, signer, [index]);
  return e.submit(u!.unsignedXdr);
};
const milestone = async (e: FakeEscrow, contractId: string, index: number) => (await e.getEscrow(contractId)).milestones[index]!;

describe("FakeEscrow models the v1 campaign lifecycle", () => {
  it("deploy → fund → append → deliver → approve → release → dispute close → sweep", async () => {
    const e = new FakeEscrow();
    const contractId = await deployed(e);

    await e.submit((await e.buildFund(contractId, roles.funder, "100", e.rolesOf(contractId))).unsignedXdr);
    expect((await e.getEscrow(contractId)).balance).toBe("100");

    await e.appendMilestones(contractId, [
      { description: "s1", amount: "10", receiver: "G_C1" },
      { description: "s2", amount: "10", receiver: "G_C2" },
    ], e.rolesOf(contractId));
    await e.markDelivered(contractId, [
      { index: 1, evidence: "https://x.com/a/status/1" },
      { index: 2, evidence: "https://x.com/b/status/2" },
    ]);

    await expect(release(e, contractId, 1)).rejects.toThrow(/not releasable/);

    await e.approveMilestones(contractId, [1, 2]);
    await release(e, contractId, 1);
    await release(e, contractId, 2);
    expect((await e.getEscrow(contractId)).balance).toBe("80");

    const tooEarly = await e.buildWithdrawRemaining(contractId, roles.disputeResolver, [{ address: roles.funder, amount: "80" }]);
    await expect(e.submit(tooEarly.unsignedXdr)).rejects.toThrow(/fully processed/);

    await dispute(e, contractId, roles.funder, 0);
    const sweep = await e.buildWithdrawRemaining(contractId, roles.disputeResolver, [{ address: roles.funder, amount: "80" }]);
    await e.submit(sweep.unsignedXdr);
    expect((await e.getEscrow(contractId)).balance).toBe("0");
  });

  it("refuses a fund or append naming roles the escrow does not hold", async () => {
    const e = new FakeEscrow();
    const contractId = await deployed(e);
    const other = { ...e.rolesOf(contractId), releaseSigner: "G_SOMEONE_ELSE" };
    await expect(e.buildFund(contractId, roles.funder, "1", other)).rejects.toThrow(/roles/);
    await expect(e.appendMilestones(contractId, [{ description: "x", amount: "1", receiver: "G_C1" }], other)).rejects.toThrow(/roles/);
  });

  it("refuses a receiver that is the dispute resolver and a resolver raising a dispute", async () => {
    const e = new FakeEscrow();
    const contractId = await deployed(e);
    await expect(e.appendMilestones(contractId, [{ description: "x", amount: "1", receiver: roles.disputeResolver }], e.rolesOf(contractId))).rejects.toThrow(
      /dispute resolver/,
    );
    await expect(dispute(e, contractId, roles.disputeResolver, 0)).rejects.toThrow(/cannot raise/);
  });

  it("a winner may dispute the own milestone, even an approved one, and nobody else's; it can then not be released", async () => {
    const e = new FakeEscrow();
    const contractId = await approved(e, ["G_C1", "G_C2"]);
    await expect(dispute(e, contractId, "G_C1", 2)).rejects.toThrow(/may not dispute/);
    await dispute(e, contractId, "G_C1", 1);
    await expect(dispute(e, contractId, "G_C1", 1)).rejects.toThrow(/already in dispute/);
    await expect(release(e, contractId, 1)).rejects.toThrow(/not releasable/);
  });

  it("only the resolver resolves; a resolved milestone is no longer disputed and is final", async () => {
    const e = new FakeEscrow();
    const contractId = await approved(e, ["G_C1"]);
    await dispute(e, contractId, "G_C1", 1);
    const resolve = async (by: string, amount: string) => e.submit((await e.buildResolve(contractId, by, 1, [{ address: "G_C1", amount }])).unsignedXdr);
    await expect(resolve(roles.funder, "10")).rejects.toThrow(/dispute resolver/);
    await expect(resolve(roles.disputeResolver, "10.1")).rejects.toThrow(/invalid distribution total/);
    await expect(resolve(roles.disputeResolver, "0")).rejects.toThrow(/invalid distribution total/);
    await resolve(roles.disputeResolver, "10");
    expect(await milestone(e, contractId, 1)).toMatchObject({ resolved: true, disputed: false, released: false, status: "resolved" });
    await expect(release(e, contractId, 1)).rejects.toThrow(/not releasable/);
    expect((await e.getEscrow(contractId)).balance).toBe("90");
  });

  it("holds at most 50 milestones, and never two for one submission", async () => {
    const e = new FakeEscrow();
    const contractId = await deployed(e);
    const append = (from: number, n: number) =>
      e.appendMilestones(contractId, Array.from({ length: n }, (_, i) => ({ description: `s${from + i} url`, amount: "1", receiver: "G_C1" })), e.rolesOf(contractId));
    await append(1, 48);
    await expect(append(49, 2)).rejects.toThrow(/too many/);
    await expect(append(48, 1)).rejects.toMatchObject({ code: "CONFLICT" });
    await append(49, 1);
    expect((await e.getEscrow(contractId)).milestones).toHaveLength(50);
  });
});

describe("FakeEscrow models the network under it", () => {
  it("of two transactions built together from one account only the first lands", async () => {
    const e = new FakeEscrow();
    const contractId = await approved(e, ["G_C1", "G_C2"]);
    const [first, second] = await e.buildRelease(contractId, roles.funder, [1, 2]);
    await e.submit(first!.unsignedXdr);
    await expect(e.submit(second!.unsignedXdr)).rejects.toMatchObject({ message: expect.stringMatching(/tx_bad_seq/), details: { status: 400 } });
    expect((await milestone(e, contractId, 2)).released).toBe(false);
  });

  it("a node behind the network shows each change some reads late; one that stopped never does", async () => {
    const e = new FakeEscrow();
    const contractId = await deployed(e);
    const fund = async () => e.submit((await e.buildFund(contractId, roles.funder, "1", e.rolesOf(contractId))).unsignedXdr);
    const read = async () => (await e.readOnChain(contractId)).balance;
    e.lag = 2;
    await fund();
    expect([await read(), await read(), await read()]).toEqual(["0", "0", "1"]);
    expect((await e.getEscrow(contractId)).balance).toBe("1");
    e.lag = Infinity;
    await fund();
    await fund();
    expect(await e.waitUntil(async () => (await read()) !== "1")).toBe(false);
  });

  it("a transaction whose reply was lost can still land later", async () => {
    const e = new FakeEscrow();
    const contractId = await deployed(e);
    const { unsignedXdr } = await e.buildFund(contractId, roles.funder, "5", e.rolesOf(contractId));
    e.failNextSubmit("lands-late");
    await expect(e.submit(unsignedXdr)).rejects.toThrow(/timed out/);
    expect(await e.txSucceeded(txHashOf(unsignedXdr))).toBe(false);
    expect(e.landLate()).toBe(1);
    expect(await e.txSucceeded(txHashOf(unsignedXdr))).toBe(true);
    expect((await e.getEscrow(contractId)).balance).toBe("5");
  });

  it("the platform's own transactions name their hash before they are sent, and fail the ways a wallet's do", async () => {
    const e = new FakeEscrow();
    const contractId = await deployed(e);
    const seen: string[] = [];
    const append = (n: number) =>
      e.appendMilestones(contractId, [{ description: `s${n} url`, amount: "1", receiver: "G_C1" }], e.rolesOf(contractId), async (hash) => void seen.push(hash));
    expect(await append(1)).toEqual({ txHash: seen[0] });
    e.failNextServerOp("landed-then-throw");
    await expect(append(2)).rejects.toThrow(/timed out/);
    expect(await e.txSucceeded(seen[1]!)).toBe(true);
    e.failNextServerOp("refused");
    await expect(append(3)).rejects.toMatchObject({ details: { status: 400 } });
    expect(await e.txSucceeded(seen[2]!)).toBe(false);
    expect((await e.getEscrow(contractId)).milestones).toHaveLength(3);
  });
});
