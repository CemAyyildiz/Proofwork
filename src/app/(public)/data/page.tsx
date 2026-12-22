import type { Metadata } from "next";
import Link from "next/link";
import { publicEnv } from "@/config/public-env";

export const metadata: Metadata = {
  title: "What Proofwork stores",
  description: "What Proofwork stores about a wallet, why, who sees it and how to erase it.",
};

type Row = { what: string; why: string; who: string; erase: string };

/**
 * The stored-data notice. Each row states what the code stores and shows;
 * keep it in step with `db/schema.ts` and `services/own-data.ts`.
 */
const ROWS: Row[] = [
  {
    what: "Wallet address, first and last sign-in time",
    why: "Your wallet is your account. The times count registered wallets.",
    who: "You and the operator. Public pages show totals only.",
    erase: "Not erasable: it is the key every other record hangs on.",
  },
  {
    what: "Sign-in challenges and the time of your last sign-out",
    why: "To check each sign-in once, and to end every session when you sign out.",
    who: "The operator.",
    erase: "Not erasable.",
  },
  {
    what: "Display name and bio",
    why: "Your public page, with your approved work, your payouts and the listed campaigns you funded.",
    who: "Anyone, on /u/<your wallet>.",
    erase: "Settings › Your data › Erase profile. Your public page goes away.",
  },
  {
    what: "Telegram username, city and country",
    why: "To reach you about your bounties.",
    who: "You and the operator. Never on a public page.",
    erase: "Settings › Your data › Erase profile.",
  },
  {
    what: "X account numeric ID, and when it was connected to and disconnected from your wallet",
    why: "To check that a submitted post was written by your X account, and to let one X account enter a campaign once.",
    who: "You and the operator. Your public page links your X account. Reviewers see how many other wallets it was connected to, never which.",
    erase: "Settings › X account › Disconnect. The connection history stays.",
  },
  {
    what: "Submissions: the post link (which contains your X handle) and ID, the X account ID it was checked against, the account that created your wallet (read from Stellar), and when X last found the post, missed it, or reported it not visible because the account is protected or suspended",
    why: "To review the post, pay it, and notice when it is deleted on X.",
    who: "Reviewers, the campaign's funder and the operator. A reviewed post is linked from its public decision record, and a passed one from your public page, until it is removed from X.",
    erase: "Not erasable: decisions and payouts depend on it.",
  },
  {
    what: "Review decisions: outcome, signals, the reviewer's note and wallet, and the record's hash",
    why: "So anyone can check a decision against its Stellar transaction.",
    who: "Anyone, on the decision's /verify page and on Stellar.",
    erase: "Not erasable: the hash is on Stellar.",
  },
  {
    what: "Payouts: amount, place and release transaction",
    why: "To pay you from the escrow and show that it was paid.",
    who: "Anyone, on your public page and on Stellar.",
    erase: "Not erasable: the payment is on Stellar.",
  },
  {
    what: "Campaigns you funded and decisions you made as a reviewer, with how long each review took",
    why: "To run the campaign's escrow and payouts, and to let anyone check each decision.",
    who: "Anyone: a campaign is public on its page and its escrow, with your wallet, on Stellar, and a listed one you funded also on your public page; a decision is public on its /verify page with your wallet. Review times: you and the operator.",
    erase: "Not erasable: escrows, payouts and decision hashes depend on them.",
  },
  {
    what: "Funder access requests (team and note), roles and their change log",
    why: "To decide who can fund or review campaigns.",
    who: "The team name: anyone, on the campaigns you fund. The note, your roles and the change log: you and the operator.",
    erase: "Not erasable.",
  },
  {
    what: "A block by the operator: when, the reason and the operator's wallet, kept in the change log with its lifting",
    why: "To stop a wallet that abuses campaigns from submitting, connecting X, requesting funder access or appealing. Its past decisions and payouts stay.",
    who: "You (the campaign page and your data download show the reason) and the operator.",
    erase: "Not erasable. The operator can lift the block.",
  },
  {
    what: "Rate-limit counters keyed by your wallet or IP address",
    why: "To stop abuse of sign-in and every write.",
    who: "Not shown to anyone; they only count requests.",
    erase: "They expire on their own after the limit's time window.",
  },
  {
    what: "Server logs, which can name your wallet next to an error or a check",
    why: "To find and fix faults.",
    who: "The operator.",
    erase: "Kept for the hosting provider's log retention period.",
  },
];

/** Plain text: what is stored about a wallet, why, who sees it and how to erase it. Linked from the footer and from settings. */
export default function DataPage() {
  return (
    <div className="bg-canvas px-5 pb-24 pt-32 text-white sm:px-6 md:pt-40">
      <div className="mx-auto max-w-6xl">
        <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-white/55">Your data</p>
        <h1 className="mt-4 font-display text-[clamp(2.6rem,7vw,5rem)] leading-[0.9]" style={{ fontVariationSettings: '"wdth" 78, "wght" 900' }}>
          What Proofwork stores.
        </h1>
        <div className="mt-6 max-w-2xl space-y-4 text-[16px] leading-relaxed text-white/70">
          <p>
            Proofwork on {publicEnv.networkName} stores the records below, keyed to your wallet address. It stores no email, no password, no post text,
            and no X name or token. The link of a post you submit contains your X handle.
          </p>
          <p>
            Signed in, you can download every record keyed to your wallet as a JSON file, except sign-in challenges, rate-limit counters and server
            logs, and erase your profile fields from{" "}
            <Link href="/profile?tab=settings&section=privacy" className="font-semibold text-accent underline-offset-4 hover:underline">
              Settings › Your data
            </Link>
            .
          </p>
        </div>

        <div role="region" aria-label="What is stored" tabIndex={0} className="mt-12 overflow-x-auto">
          <table className="w-full min-w-[760px] border-collapse text-left text-[14.5px] leading-relaxed">
            <caption className="sr-only">What is stored, why, who sees it and how to erase it</caption>
            <thead>
              <tr className="border-b-2 border-white/25 font-mono text-[11px] uppercase tracking-[0.16em] text-white/60">
                <th scope="col" className="py-3 pr-6 font-medium">
                  What
                </th>
                <th scope="col" className="py-3 pr-6 font-medium">
                  Why
                </th>
                <th scope="col" className="py-3 pr-6 font-medium">
                  Who sees it
                </th>
                <th scope="col" className="py-3 font-medium">
                  How to erase it
                </th>
              </tr>
            </thead>
            <tbody>
              {ROWS.map((r) => (
                <tr key={r.what} className="border-b border-white/10 align-top">
                  <th scope="row" className="py-4 pr-6 font-semibold text-white">
                    {r.what}
                  </th>
                  <td className="py-4 pr-6 text-white/70">{r.why}</td>
                  <td className="py-4 pr-6 text-white/70">{r.who}</td>
                  <td className="py-4 text-white/70">{r.erase}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
