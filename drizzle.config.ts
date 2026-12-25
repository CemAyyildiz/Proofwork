import { defineConfig } from "drizzle-kit";

// Migrations run as the tables' owner. The app's own DATABASE_URL is the restricted
// `proofwork_app` role (migration 0024), which cannot alter the schema, so the owner's
// URL is given separately; DATABASE_URL is the fallback where both are still one role.
// The template leaves the owner's line empty, which counts as not set.
const url = process.env["MIGRATION_DATABASE_URL"]?.trim() || process.env["DATABASE_URL"]?.trim();
if (!url) throw new Error("MIGRATION_DATABASE_URL or DATABASE_URL is required for drizzle-kit");
// Host and database only, never the credentials: the last thing printed before a migration is where it goes.
try {
  const target = new URL(url);
  process.stderr.write(`drizzle-kit target: ${target.host}${target.pathname}\n`);
} catch {
  throw new Error("the drizzle-kit database URL is not a URL");
}

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./src/db/migrations",
  dialect: "postgresql",
  dbCredentials: { url },
  strict: true,
  verbose: true,
});
