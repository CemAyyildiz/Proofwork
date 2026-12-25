/**
 * Stands in for `@openzeppelin/relayer-plugin-channels` in the build (next.config.ts).
 * The sealed-review SDK imports that package by name in a submitter Proofwork never
 * configures, and the bundler would put it, AGPL code, into the public files for it.
 */
export class ChannelsClient {
  constructor() {
    throw new Error("Proofwork ships no relayer: a sealed review submits its own transactions");
  }
}
