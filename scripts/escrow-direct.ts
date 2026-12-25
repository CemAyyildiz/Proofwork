import { Asset, rpc, StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { NETWORKS } from "../src/config/network";
import { publicEnv } from "../src/config/public-env";
import { sorobanEscrowReader } from "../src/escrow/chain-read";
import { buildDirect, directCall, directStepOf, payeeOf } from "../src/escrow/direct";
import { operatorCommand } from "../src/lib/operator-command";
import { failure, setValues } from "./shared";

/**
 * Operator tool: write an escrow transaction without Trustless Work, for when
 * its service is down and for settling a prize in dispute, which no page of
 * the app does. Reads the escrow from the ledger, builds the one call,
 * has it simulated by the Soroban RPC and prints it unsigned. No key is read
 * and nothing is sent: the wallet named in the output signs and submits it,
 * for example in Stellar Lab (https://lab.stellar.org, "Sign transaction").
 *
 *   pnpm escrow:direct <contract>                              the escrow as the ledger holds it
 *   pnpm escrow:direct <contract> release <milestone>          pay an approved prize (the funder signs)
 *   pnpm escrow:direct <contract> dispute <milestone>          0 closes the campaign, any other puts that prize in the resolver's hands (the funder signs)
 *   pnpm escrow:direct <contract> resolve <milestone> <G...>=<amount> [...]   settle a dispute (the resolver signs)
 *   pnpm escrow:direct <contract> withdraw                     the whole balance to the funder (the resolver signs)
 *
 * The app does not see such a transaction by itself. Record it afterwards
 * with `pnpm escrow:close <contract> --record <tx hash>`; a close is recorded
 * when the funder presses Close in the app. The network is the one named by
 * NEXT_PUBLIC_STELLAR_NETWORK (testnet when unset).
 *
 * Exit codes: 0 done · 1 refused or failed · 2 bad arguments or environment.
 */
const USAGE = "usage: pnpm escrow:direct <contract> [release <milestone> | dispute <milestone> | resolve <milestone> <G...>=<amount> [...] | withdraw]";
const envSchema = z.object({
  SOROBAN_RPC_URL: z.string().url().default(NETWORKS[publicEnv.network].sorobanRpcUrl),
  USDC_ISSUER: z.string().default(publicEnv.usdcIssuer),
});

const say = (line = "") => process.stdout.write(`${line}\n`);

function exit(code: 1 | 2, message: string): never {
  process.stderr.write(`${message}\n`);
  if (code === 2) process.stderr.write(`${USAGE}\n`);
  process.exit(code);
}

async function main(): Promise<void> {
  const [contractId = "", ...words] = process.argv.slice(2).filter((a, i) => !(i === 0 && a === "--"));
  if (!StrKey.isValidContract(contractId)) exit(2, "the first argument must be an escrow contract ID (C...)");
  const step = words.length === 0 ? null : directStepOf(words);
  if (words.length > 0 && !step) exit(2, "expected one step after the contract ID");
  const parsed = envSchema.safeParse(setValues());
  if (!parsed.success) exit(2, `invalid environment\n${z.prettifyError(parsed.error)}`);
  const env = parsed.data;
  const passphrase = publicEnv.networkPassphrase;

  const state = await sorobanEscrowReader(env.SOROBAN_RPC_URL, new Asset("USDC", env.USDC_ISSUER).contractId(passphrase))(contractId);
  say(`${publicEnv.networkName} · ${state.title || state.engagementId} · ${state.balance} USDC in escrow`);
  for (const m of state.milestones) {
    const flags = (["approved", "released", "disputed", "resolved"] as const).filter((f) => m[f]);
    say(`  ${m.index}  ${m.amount} USDC → ${m.receiver}  ${flags.join(", ") || "open"}  ${m.description}`);
  }
  if (!step) return;

  const planned = directCall(state, step);
  const { unsignedXdr, txHash } = await buildDirect(state, planned, { rpc: new rpc.Server(env.SOROBAN_RPC_URL), passphrase });
  say();
  say(`Step: ${planned.call.kind.replace("_", " ")}${"index" in planned.call ? ` of milestone ${planned.call.index}` : ""}`);
  if ("distributions" in planned.call) {
    for (const d of planned.call.distributions) {
      const who = payeeOf(state, "index" in planned.call ? planned.call.index : 0, d.address);
      say(`  ${d.amount} USDC → ${d.address}${who ? ` (the ${who})` : ""}, less the escrow's 0.3% fee`);
      if (!who) say("  CHECK THIS ADDRESS: it is neither the winner of this prize nor the funder, and a payment cannot be taken back");
    }
  }
  say(`Signed by: ${planned.source}`);
  say(`Valid for ten minutes. Transaction hash: ${txHash}`);
  say();
  say(unsignedXdr);
  say();
  say(
    planned.call.kind === "dispute"
      ? planned.call.index === 0
        ? "Not signed, not sent. A close done this way is recorded when the funder presses Close in the app."
        : `Not signed, not sent. Once it is on Stellar, the dispute resolver settles the prize with: ${operatorCommand(`pnpm escrow:direct ${contractId} resolve ${planned.call.index} <G...>=<amount>`)}. Until then the campaign cannot close.`
      : `Not signed, not sent. Once it is on Stellar, record it with: ${operatorCommand(`pnpm escrow:close ${contractId} --record ${txHash}`)}`,
  );
}

main().catch((e: unknown) => exit(1, failure("escrow:direct", e)));
