import { publicEnv } from "@/config/public-env";

/**
 * A command for the operator to run next, about something on this network. It
 * names the network itself: `.env` on the operator's machine may be for the
 * other one, where the same contract and transaction do not exist.
 */
export const operatorCommand = (command: string): string => `NEXT_PUBLIC_STELLAR_NETWORK=${publicEnv.network} ${command}`;
