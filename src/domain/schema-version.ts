/** One entry of drizzle's journal. `when` is also what it writes to its own table once the migration has run. */
export interface Migration {
  when: number;
  tag: string;
}

export interface SchemaVersion {
  /**
   * "behind": this code expects a migration the database has not had, so reads of the
   * changed tables fail. "ahead" is normal: a migration runs before its code is deployed,
   * and the old code runs on the new schema.
   */
  state: "current" | "ahead" | "behind";
  detail: string;
}

/**
 * The database's newest migration, or null when it has none, against the journal
 * shipped with this code. `/api/health`, `pnpm preflight` and the check before a
 * production build all decide by this.
 */
export function schemaVersion(applied: number | null, journal: readonly Migration[]): SchemaVersion {
  const want = journal.at(-1);
  if (!want) throw new Error("migration journal is empty");
  if (applied === want.when) return { state: "current", detail: `at ${want.tag}` };
  if (applied !== null && applied > want.when) return { state: "ahead", detail: "database ahead of build" };
  const have = applied === null ? "no migration" : (journal.find((m) => m.when === applied)?.tag ?? "a migration this build does not know");
  return { state: "behind", detail: `database has ${have}, this build expects ${want.tag}` };
}

export interface GateResult {
  /** 1 stops the build: the deployment that is live stays live. */
  exitCode: 0 | 1;
  line: string | null;
}

export interface GateInput {
  /** Vercel's VERCEL_ENV: only a production build is checked. */
  vercelEnv: string | undefined;
  /** The database's newest migration, or null when it has none. */
  applied: () => Promise<number | null>;
  journal: readonly Migration[];
  timeoutMs: number;
}

/** Postgres's code for a table that does not exist: a database where no migration ever ran. */
const UNDEFINED_TABLE = "42P01";

/** The first error code in the chain of causes. The message is never printed: a driver may put the address of the database in it. */
function errorCode(e: unknown): string {
  let cur: unknown = e;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth++) {
    const { code, cause } = cur as { code?: unknown; cause?: unknown };
    if (typeof code === "string") return code;
    cur = cause;
  }
  return "no error code";
}

/**
 * Whether a production build may go on. It stops only when the database has
 * answered and is behind: a database that does not answer must not hold back an
 * urgent fix, and `/api/health` reports it.
 */
export async function migrationGate({ vercelEnv, applied, journal, timeoutMs }: GateInput): Promise<GateResult> {
  if (vercelEnv !== "production") return { exitCode: 0, line: null };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let version: SchemaVersion;
  try {
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("timed out"), { code: "TIMEOUT" })), timeoutMs);
    });
    version = schemaVersion(await Promise.race([applied(), late]), journal);
  } catch (e) {
    const code = errorCode(e);
    if (code !== UNDEFINED_TABLE) return { exitCode: 0, line: `migration check: WARNING, the database could not be read (${code}), so its migrations were not checked. The build goes on.` };
    version = schemaVersion(null, journal);
  } finally {
    clearTimeout(timer);
  }
  return version.state === "behind"
    ? { exitCode: 1, line: `migration check: ${version.detail}. Run pnpm db:migrate on this deployment's database, then deploy again. The live deployment was not changed.` }
    : { exitCode: 0, line: `migration check: ${version.detail}` };
}
