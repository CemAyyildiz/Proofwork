import type { Metadata } from "next";
import Link from "next/link";
import { publicEnv } from "@/config/public-env";
import { SETTINGS_TITLES, settingsPath, type SettingsSection } from "@/domain/profile";
import { shareMeta } from "@/lib/share-meta";

const title = "What Proofwork stores";
const description = "What Proofwork stores about a wallet, why, who sees it and how to erase it.";
export const metadata: Metadata = { title, description, ...shareMeta(title, description) };

const settings = (s: SettingsSection) => `Settings › ${SETTINGS_TITLES[s]}`;

type Row = { what: string; why: string; who: string; erase: string; /** The settings section where it is erased. */ section?: SettingsSection };

/**
 * The stored-data notice. Each row states what the code stores and shows;
 * keep it in step with `db/schema.ts` and `services/own-data.ts`.
 */
const ROWS: Row[] = [
  {
    what: "Wallet address, first and last sign-in time",
    why: "Your wallet is your account. The times are used for weekly totals of registered and active wallets.",
    who: "The times: you and the operator. The address: also the funder of a campaign you entered and, after the campaign closes, its reviewers. It is public on your public page and, when you are paid, on Stellar.",
    erase: "Not erasable: it is the key every other record hangs on.",
  },
  {
    what: "Sign-in challenges and the time of your last sign-out",
    why: "To check each sign-in once, and to end every session when you sign out. Used challenges are kept as your sign-in history, with the time of each sign-in, and counted in weekly totals.",
    who: "The operator.",
    erase: "Not erasable. A challenge that was never used is deleted.",
  },
  {
    what: "Display name and bio",
    why: "Your public page, with your approved work, your payouts and the listed campaigns you funded.",
    who: "Anyone, on /u/<your wallet>.",
    erase: `${settings("privacy")} › Erase profile. Your public page goes away.`,
    section: "privacy",
  },
  {
    what: "Telegram username, city and country",
    why: "To reach you about your bounties, and to count users per country.",
    who: "You and the operator, who can download it with the list of connected X accounts. Never on a public page.",
    erase: `${settings("privacy")} › Erase profile.`,
    section: "privacy",
  },
  {
    what: "X account numeric ID, and when it was connected to and disconnected from your wallet",
    why: "To check that a submitted post was written by your X account, to let one X account enter a campaign once, to keep the X account of a blocked wallet from entering campaigns from another one, and so that the operator can reach you on X.",
    who: "You and the operator, in a list of connected X accounts with their wallets. Your public page links your X account. Reviewers and the funder of a campaign you entered see how many other wallets it was connected to, never which.",
    erase: `${settings("connections")} › Disconnect. Not while a campaign is still open in which your post is in review, has passed, or can still get its re-review, and not while your wallet is blocked. The connection history stays.`,
    section: "connections",
  },
  {
    what: "Submissions: the post link (which contains your X handle) and ID, the X account ID it was checked against, the account that created your wallet (read from Stellar), and when X last found the post, missed it, or reported it not visible because the account is protected or suspended",
    why: "To review the post, pay it, and notice when it is deleted on X. The account that created your wallet is used to tell the reviewer and the funder when other wallets created by the same account entered the campaign, and the reviewer whether the campaign's funder created yours. The reviewer also sees how many of your earlier paid posts are gone from X. These are numbers and yes-or-no notes, never a wallet.",
    who: "Reviewers, the campaign's funder and the operator. A reviewed post is linked from its public decision record, and a passed one from your public page, until it is removed from X. The link of a post that gets a prize also goes into the escrow contract: see Payouts.",
    erase: "Not erasable: decisions and payouts depend on it.",
  },
  {
    what: "Review decisions: outcome, signals, the reviewer's note and wallet, and the record's hash",
    why: "So anyone can check a decision against its Stellar transaction.",
    who: "Anyone, on the decision's /verify page. Stellar holds the outcome, the reason code and the hash. The note is kept by Proofwork and is not part of the hashed record. A decision that is still being written to Stellar is seen by the operator only.",
    erase: "Not erasable: the hash is on Stellar, and the note belongs to the decision.",
  },
  {
    what: "Payouts: amount, place and release transaction",
    why: "To pay you from the escrow and show that it was paid.",
    who: "Anyone, on your public page and on Stellar. If your post gets a prize, the link of the post, your wallet and the amount are written into the campaign's escrow contract and stay there, also when the post is removed from X or you erase your profile. That link holds the post's number, not your X name; an older one may hold the name too.",
    erase: "Not erasable: the payment and the contract are on Stellar.",
  },
  {
    what: "Campaigns you funded and decisions you made as a reviewer, with how long each review took",
    why: "To run the campaign's escrow and payouts, and to let anyone check each decision.",
    who: "Anyone: a campaign is public on its page and its escrow, with your wallet, on Stellar, and a listed one you funded also on your public page; a decision is public on its /verify page with your wallet. Review times: you and the operator, and the campaign's funder and its reviewers in the review log.",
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
    why: "To stop a wallet that abuses campaigns from submitting, connecting X, requesting funder access, appealing, reviewing or being given a new prize. The campaigns it funds take no posts and give no new prizes meanwhile. Its past decisions and payouts stay.",
    who: "You (your account, the campaign page and your data download show the reason) and the operator. The funder of a campaign you entered sees that your wallet is blocked, not why. If you fund a campaign, its public page tells everyone that its funder is blocked, not why.",
    erase: "Not erasable. The operator can lift the block.",
  },
  {
    what: "Rate-limit counters keyed by your wallet, your X account's ID or your IP address",
    why: "To stop abuse of sign-in and every write.",
    who: "Not shown to anyone; they only count requests.",
    erase: "They expire on their own after the limit's time window.",
  },
  {
    what: "If a campaign used a sealed review: its reviewers' wallets, their sealed and opened answers, and the transactions that carry them",
    why: "To compare the two reviews before a decision is recorded.",
    who: "The reviewer, for their own part, and the operator. The transactions are public on Stellar's test network.",
    erase: "Not erasable.",
  },
  {
    what: "Page views, counted by Vercel Web Analytics without a cookie: the page, the site you came from, the country, region and city your connection seems to be in, browser, operating system and device type",
    why: "To see which pages are used.",
    who: "The operator, as totals per page. Who was signed in is not counted. The public page of a wallet is counted without the address; older counts may still hold it.",
    erase: "Kept by Vercel.",
  },
  {
    what: "Two cookies: the session cookie, which keeps you signed in for up to 24 hours, and a second cookie used only while you connect X, for up to one hour",
    why: "To know which wallet is asking, and to finish the X connection you started.",
    who: "Your browser sends them to Proofwork only.",
    erase: "Sign out to remove the first. The second goes when you return from X.",
  },
  {
    what: "Server logs, which can name your wallet next to an error, a check or the start of an X connection. Vercel, which runs the site, keeps a log of requests of its own: it can hold the address of the page, your IP address and your browser.",
    why: "To find and fix faults.",
    who: "The operator and Vercel.",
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
            Signed in, you can download these records as a JSON file, except sign-in challenges, rate-limit counters, server logs, page views, a
            decision that is still being written to Stellar and the operator&apos;s side of a sealed review. You can also erase your profile fields.
            Both are under{" "}
            <Link href={settingsPath("privacy")} className="font-semibold text-accent underline-offset-4 hover:underline">
              {settings("privacy")}
            </Link>
            .
          </p>
          <p>
            Other companies run parts of the service and process what passes through them: Vercel (hosting, logs and page views), Supabase or Neon (the
            database), Upstash (rate limits), X (the X connection and the post checks), Trustless Work (building escrow transactions) and
            Stellar&apos;s public servers, which your browser asks directly for balances and for the transactions you check.
          </p>
          <p>
            Pressing Connect wallet loads WalletConnect&apos;s software, run by Reown. It connects to their servers, which see your IP address and
            the page you are on, also when you then choose another wallet.
          </p>
        </div>

        {/* A table from md up. On a phone four columns do not fit, so each row is a card and its lines name their column. */}
        <div className="mt-12">
          <table className="w-full border-collapse text-left text-[14.5px] leading-relaxed max-md:block">
            <caption className="sr-only">What is stored, why, who sees it and how to erase it</caption>
            <thead className="max-md:hidden">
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
            <tbody className="max-md:block max-md:border-t-2 max-md:border-white/25">
              {ROWS.map((r) => (
                <tr key={r.what} className="border-b border-white/10 align-top max-md:block max-md:space-y-3 max-md:py-6">
                  <th scope="row" className="font-semibold text-white max-md:block md:py-4 md:pr-6">
                    {r.what}
                  </th>
                  <td className="text-white/70 max-md:block md:py-4 md:pr-6">
                    <LineName>Why</LineName>
                    {r.why}
                  </td>
                  <td className="text-white/70 max-md:block md:py-4 md:pr-6">
                    <LineName>Who sees it</LineName>
                    {r.who}
                  </td>
                  <td className="text-white/70 max-md:block md:py-4">
                    <LineName>How to erase it</LineName>
                    {r.erase}
                    {r.section ? (
                      <Link href={settingsPath(r.section)} className="mt-1 block w-fit font-semibold text-accent underline-offset-4 hover:underline">
                        Open {SETTINGS_TITLES[r.section]} →
                      </Link>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

/** The column a line of a phone card belongs to. From md up the table's head says it. */
function LineName({ children }: { children: string }) {
  return <span className="mb-0.5 block font-mono text-[10.5px] uppercase tracking-[0.16em] text-white/55 md:hidden">{children}</span>;
}
