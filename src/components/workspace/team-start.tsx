import Link from "next/link";
import { plural } from "./campaign-phase";
import { Label } from "./kit";
import { formatUsdc } from "@/lib/format";

/**
 * How a team gets from here to a running campaign, for a wallet that has no
 * funder access yet: who decides, how much it may run, and what it will be
 * asked to sign.
 */
export function TeamStart({ limits, className }: { limits: { maxOpenCampaigns: number; maxOpenBudget: string }; className?: string }) {
  const budget = formatUsdc(limits.maxOpenBudget);
  const steps: Array<[title: string, body: string]> = [
    ["Ask for access", "Proofwork approves each team by hand. Send a short request with your wallet; the answer shows on this page."],
    [
      "Know the limits",
      limits.maxOpenCampaigns === 1
        ? `An approved wallet can have 1 campaign open at a time, with up to ${budget} of budget.`
        : `An approved wallet can have up to ${plural(limits.maxOpenCampaigns, "campaign", "campaigns")} open at a time, with ${budget} of budget between them.`,
    ],
    ["Sign for your own money", "Your wallet signs the escrow, the budget, each prize and the close. No prize is released without your signature."],
  ];
  return (
    <section aria-label="How a team starts" className={className}>
      <Label as="h2">For teams</Label>
      <ol className="mt-4 space-y-4 text-[14px] leading-relaxed">
        {steps.map(([title, body]) => (
          <li key={title}>
            <p className="font-semibold text-text">{title}</p>
            <p className="mt-0.5 text-white/60">{body}</p>
          </li>
        ))}
      </ol>
      <Link href="/custody" className="mt-4 inline-flex min-h-11 items-center text-[13.5px] font-semibold text-accent hover:underline">
        Custody, fees and limits →
      </Link>
    </section>
  );
}
