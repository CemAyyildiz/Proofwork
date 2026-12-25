"use client";

import Link from "next/link";
import { RouteError } from "@/components/route-states";
import { Logo } from "@/components/ui/logo";

/**
 * What the two group layouts and /welcome fall back to when they fail themselves,
 * mostly on a database that cannot be read: an error file does not wrap the layout
 * beside it, so the (public) and (workspace) ones cannot. No site header is left at
 * this point, so the way home is here.
 */
export default function RootError(props: { error: Error & { digest?: string }; retry: () => void }) {
  return (
    <main className="min-h-screen px-5 pt-6 sm:px-6">
      <Link href="/" className="inline-flex min-h-11 items-center rounded-full" aria-label="Proofwork home">
        <Logo />
      </Link>
      <RouteError
        {...props}
        note="Usually a short outage on our side. Money in escrow is not affected. If you just signed something in your wallet, it may still have reached the chain: check the campaign before you sign again."
      />
    </main>
  );
}
