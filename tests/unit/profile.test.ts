import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, payouts, profiles, submissions, xAccounts } from "@/db/schema";
import { COUNTRY_CODES, profileTabOf, profileTabPath, promptPath, promptTarget, safeNext, settingsPath, settingsSectionOf, welcomePath, welcomeStepOf } from "@/domain/profile";
import { avatarTiles } from "@/lib/avatar";
import { makeTestDb } from "./db";

/**
 * Profiles: the save schema, the owner-only write, the "Later" row, the
 * public read and page (no contact field), `next` sanitizing and the
 * `needsProfile` flag at login. The routes run for real with a signed
 * session cookie against the in-process database.
 */
const world = vi.hoisted(() => ({ jar: new Map<string, string>(), conn: undefined as unknown }));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined),
  }),
}));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined }),
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("APP_HOSTS", "https://proofwork.test");
});

const route = await import("@/app/api/profile/route");
const { default: PublicProfilePage, generateMetadata: publicMetadata } = await import("@/app/(public)/u/[pubkey]/page");
const { default: ProfilePage } = await import("@/app/(workspace)/profile/page");
const { default: WelcomePage } = await import("@/app/welcome/page");
const { ConnectX } = await import("@/components/welcome/welcome-client");
const { encodeSession } = await import("@/lib/session");
const { needsProfile } = await import("@/services/auth");
const { dismissPrompt, eraseProfile, getOwnProfile, profileHeader, profileSchema, profileView, publicProfile, saveProfile } = await import("@/services/profile");

let conn: Db;
let close: () => Promise<void>;
let ME: string;
let OTHER: string;

const FULL = { displayName: "Ada", bio: "Writes threads about Soroban.", telegram: "@ada_writes", country: "TR", city: "Izmir" };

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map();
  ME = Keypair.random().publicKey();
  OTHER = Keypair.random().publicKey();
});

afterEach(async () => {
  await close();
});

function as(pubkey: string): void {
  world.jar.set("pw_session", encodeSession(pubkey));
}

function call(method: "PUT" | "POST", body: unknown): Promise<Response> {
  const req = new Request("https://proofwork.test/api/profile", { method, headers: { "content-type": "application/json", origin: "https://proofwork.test" }, body: JSON.stringify(body) });
  return method === "PUT" ? route.PUT(req) : route.POST(req);
}

async function row(pubkey: string) {
  return (await conn.select().from(profiles).where(eq(profiles.pubkey, pubkey)).limit(1))[0] ?? null;
}

describe("profileSchema", () => {
  it("accepts the full set and strips the @ from the Telegram handle", () => {
    expect(profileSchema.parse(FULL)).toEqual({ ...FULL, telegram: "ada_writes" });
    expect(profileSchema.parse({ ...FULL, telegram: "ada_writes" }).telegram).toBe("ada_writes");
    expect(profileSchema.parse({ ...FULL, telegram: "  @ada_writes  " }).telegram).toBe("ada_writes");
  });

  it("turns Windows and old Mac line breaks in a bio into plain newlines", () => {
    expect(profileSchema.parse({ displayName: "Ada", bio: "one\r\ntwo\rthree" }).bio).toBe("one\ntwo\nthree");
  });

  it("treats missing and blank optional fields as not given", () => {
    expect(profileSchema.parse({ displayName: "  Ada  ", bio: "", telegram: "  ", country: "" })).toEqual({
      displayName: "Ada",
      bio: null,
      telegram: null,
      country: null,
      city: null,
    });
  });

  it.each([
    ["an empty name", { displayName: "   " }],
    ["a 41-character name", { displayName: "a".repeat(41) }],
    ["a name with a line break", { displayName: "Ada\nLovelace" }],
    ["a 161-character bio", { displayName: "Ada", bio: "b".repeat(161) }],
    ["a 4-character handle", { displayName: "Ada", telegram: "@abcd" }],
    ["a 33-character handle", { displayName: "Ada", telegram: "a".repeat(33) }],
    ["a handle with a dot", { displayName: "Ada", telegram: "ada.writes" }],
    ["a handle starting with a digit", { displayName: "Ada", telegram: "1ada_writes" }],
    ["a handle starting with an underscore", { displayName: "Ada", telegram: "@_adawrites" }],
    ["a handle ending with an underscore", { displayName: "Ada", telegram: "ada_writes_" }],
    ["a name with a right-to-left override", { displayName: "Ada\u202Eevil" }],
    ["a name with a bidi isolate", { displayName: "\u2066Ada\u2069" }],
    ["a name of zero-width spaces", { displayName: "\u200B\u200B" }],
    // A leading or trailing BOM is whitespace to trim(); one inside the name stays and is refused.
    ["a name with a byte-order mark inside", { displayName: "Ada\uFEFFLovelace" }],
    ["a bio with a right-to-left mark", { displayName: "Ada", bio: "hello\u200Fworld" }],
    ["a city with a left-to-right embedding", { displayName: "Ada", city: "\u202AIzmir" }],
    ["a link instead of a handle", { displayName: "Ada", telegram: "https://t.me/ada_writes" }],
    ["an unassigned country code", { displayName: "Ada", country: "XX" }],
    ["a lower-case country code", { displayName: "Ada", country: "tr" }],
    ["a country name", { displayName: "Ada", country: "Turkey" }],
    ["a 61-character city", { displayName: "Ada", city: "c".repeat(61) }],
  ])("refuses %s", (_label, input) => {
    expect(profileSchema.safeParse(input).success).toBe(false);
  });

  it("keeps the edges of every limit", () => {
    expect(profileSchema.safeParse({ displayName: "a".repeat(40), bio: "b".repeat(160), telegram: "a".repeat(32), city: "c".repeat(60) }).success).toBe(true);
    expect(profileSchema.safeParse({ displayName: "A", telegram: "abcde" }).success).toBe(true);
    expect(profileSchema.safeParse({ displayName: "A", telegram: "a___1" }).success).toBe(true);
    expect(profileSchema.safeParse({ displayName: "Ada", bio: "line one\nline two" }).success).toBe(true);
  });

  it("knows every ISO 3166-1 alpha-2 code, each with a display name", () => {
    expect(COUNTRY_CODES).toHaveLength(249);
    expect(new Set(COUNTRY_CODES).size).toBe(249);
    const names = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
    for (const code of COUNTRY_CODES) expect(names.of(code), code).toBeTruthy();
  });
});

describe("saveProfile and dismissPrompt", () => {
  it("writes the actor's row only, whatever the input names", async () => {
    await saveProfile({ ...FULL, pubkey: OTHER } as typeof FULL, { pubkey: ME }, conn);
    expect(await row(OTHER)).toBeNull();
    expect(await row(ME)).toMatchObject({ displayName: "Ada", telegram: "ada_writes", country: "TR", city: "Izmir" });
  });

  it("updates in place on a second save", async () => {
    await saveProfile(FULL, { pubkey: ME }, conn);
    const saved = await saveProfile({ displayName: "Ada L." }, { pubkey: ME }, conn);
    expect(saved).toMatchObject({ displayName: "Ada L.", bio: null, telegram: null, country: null, city: null });
    expect(await conn.select().from(profiles)).toHaveLength(1);
  });

  it("refuses an actor that is not a wallet key", async () => {
    await expect(saveProfile(FULL, { pubkey: "not-a-key" }, conn)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(dismissPrompt({ pubkey: "" }, conn)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });

  it("names the fields it refuses, and stores nothing", async () => {
    const refused = saveProfile({ ...FULL, displayName: "", telegram: "no spaces please" } as never, { pubkey: ME }, conn);
    await expect(refused).rejects.toMatchObject({ code: "VALIDATION", details: { issues: [expect.objectContaining({ path: ["displayName"] }), expect.objectContaining({ path: ["telegram"] })] } });
    expect(await row(ME)).toBeNull();
  });

  it("Later stores a row with no name and leaves a saved profile alone", async () => {
    await dismissPrompt({ pubkey: ME }, conn);
    const r = await row(ME);
    expect(r).toMatchObject({ displayName: null, telegram: null });
    expect(r?.promptedAt).toBeInstanceOf(Date);

    await saveProfile(FULL, { pubkey: OTHER }, conn);
    await dismissPrompt({ pubkey: OTHER }, conn);
    expect((await getOwnProfile(OTHER, conn))?.displayName).toBe("Ada");
  });
});

describe("eraseProfile", () => {
  it("leaves the wallet and two dates, nothing that was typed", async () => {
    await saveProfile(profileSchema.parse(FULL), { pubkey: ME }, conn);
    const asked = (await row(ME))?.promptedAt;
    await eraseProfile({ pubkey: ME }, conn);
    const left = (await row(ME)) ?? {};
    // Read from the row, so that a column added later has to be erased as well.
    expect(Object.entries(left).filter(([, value]) => value !== null).map(([column]) => column).sort()).toEqual(["promptedAt", "pubkey", "updatedAt"]);
    expect(left).toMatchObject({ pubkey: ME, promptedAt: asked });
  });
});

describe("needsProfile at login", () => {
  it("is true until the wallet saves or skips, then false for good", async () => {
    expect(await needsProfile(ME, conn)).toBe(true);
    await dismissPrompt({ pubkey: ME }, conn);
    expect(await needsProfile(ME, conn)).toBe(false);
    expect(await needsProfile(OTHER, conn)).toBe(true);
    await saveProfile(FULL, { pubkey: OTHER }, conn);
    expect(await needsProfile(OTHER, conn)).toBe(false);
  });
});

describe("safeNext", () => {
  it.each([
    ["/c/launch-week?x=connected#submit", "/c/launch-week?x=connected#submit"],
    ["/", "/"],
    ["//evil.com", "/"],
    ["//evil.com/path", "/"],
    ["https://evil.com", "/"],
    ["javascript:alert(1)", "/"],
    ["/\\evil.com", "/"],
    ["/ok\nSet-Cookie:x", "/"],
    ["/.//evil.com", "/"],
    ["/..//evil.com", "/"],
    ["/%2e//evil.com", "/"],
    ["/a/../c/x?y=1#h", "/c/x?y=1#h"],
    ["", "/"],
  ])("%j → %j", (raw, out) => {
    expect(safeNext(raw)).toBe(out);
  });

  it("refuses non-strings and very long values", () => {
    expect(safeNext(undefined)).toBe("/");
    expect(safeNext(["/a"])).toBe("/");
    expect(safeNext("/" + "a".repeat(2048))).toBe("/");
  });

  it("round-trips the welcome link the wallet button builds", () => {
    const next = new URL(promptPath("/c/launch-week?x=connected"), "https://proofwork.test").searchParams.get("next");
    expect(safeNext(next)).toBe("/c/launch-week?x=connected");
  });
});

describe("promptTarget", () => {
  it("sends a wallet that needs a profile to the welcome flow with its full location", () => {
    expect(promptTarget(true, "/c/x", "?y=1", "#a")).toBe("/welcome?next=%2Fc%2Fx%3Fy%3D1%23a");
    // The account page is not the prompt any more: a first sign-in there still gets the welcome.
    expect(promptTarget(true, "/profile", "", "")).toBe("/welcome?next=%2Fprofile");
  });

  it("stays put when no welcome is due or the welcome is already open", () => {
    expect(promptTarget(false, "/c/x", "?y=1", "#a")).toBeNull();
    expect(promptTarget(true, "/welcome", "?step=x", "")).toBeNull();
  });
});

describe("welcome steps", () => {
  it("starts a nameless wallet on the name, a named one on X, and shows an X outcome on the X step", () => {
    expect(welcomeStepOf({}, false)).toBe("name");
    expect(welcomeStepOf({}, true)).toBe("x");
    expect(welcomeStepOf({ step: "done" }, false)).toBe("done");
    expect(welcomeStepOf({ step: "nope" }, false)).toBe("name");
    expect(welcomeStepOf({ step: ["x"] }, false)).toBe("name");
    expect(welcomeStepOf({ step: "done", x: "connected" }, true)).toBe("x");
  });

  it("carries where the flow ends, and leaves out the default", () => {
    expect(welcomePath("x", "/c/launch?y=1")).toBe("/welcome?step=x&next=%2Fc%2Flaunch%3Fy%3D1");
    expect(welcomePath("done", "/")).toBe("/welcome?step=done");
  });
});

describe("/profile settings", () => {
  async function page(params: Record<string, string>): Promise<string> {
    return renderToStaticMarkup((await ProfilePage({ searchParams: Promise.resolve({ tab: "settings", ...params }) })) as ReactElement);
  }

  it("shows one section at a time, Profile by default, and marks it in the section nav", async () => {
    as(ME);
    let html = await page({});
    expect(html).toContain('name="displayName"');
    expect(html).not.toContain("Danger zone");
    expect(html).toMatch(/<a href="\/profile\?tab=settings"[^>]*aria-current="page"/);
    html = await page({ section: "privacy" });
    expect(html).toContain("Danger zone");
    expect(html).not.toContain('name="displayName"');
    expect(html).toMatch(/<a href="\/profile\?tab=settings&amp;section=privacy"[^>]*aria-current="page"/);
  });

  it("opens the section an outcome belongs to: X on Connections, an erase on Privacy", async () => {
    as(ME);
    expect(await page({ x: "connected" })).toContain("Connections");
    expect(await page({ erased: "1" })).toContain("Profile fields erased.");
  });

  it("says that the fields were erased only while they are, whatever the address says", async () => {
    as(ME);
    const fields = { displayName: "Ada", telegram: "ada_writes" };
    await saveProfile(fields, { pubkey: ME }, conn);
    expect(await page({ erased: "1" })).not.toContain("Profile fields erased.");
    await eraseProfile({ pubkey: ME }, conn);
    expect(await page({ erased: "1" })).toContain("Profile fields erased.");
    await saveProfile(fields, { pubkey: ME }, conn);
    expect(await page({ erased: "1" })).not.toContain("Profile fields erased.");
  });

  it("offers no skip in settings: that belongs to the welcome flow", async () => {
    as(ME);
    expect(await page({})).not.toMatch(/skip/i);
  });
});

describe("publicProfile", () => {
  /** One campaign per submission: a wallet submits once to each campaign. */
  async function campaign(id: string): Promise<void> {
    await conn.insert(campaigns).values({
      id,
      slug: id === "c_s1" ? "launch-week" : `slug-${id}`,
      title: `Campaign ${id}`,
      brief: "A brief long enough to pass validation.",
      rewardAmount: "5",
      budget: "100",
      deadlineAt: new Date(Date.now() + 86_400_000),
      fundedAt: new Date(),
      funderPubkey: "G_FUNDER",
      disputeResolverPubkey: "G_DR",
    });
  }

  async function submission(id: string, contributor: string, status: typeof submissions.$inferInsert.status): Promise<void> {
    await campaign(`c_${id}`);
    await conn.insert(submissions).values({ id, shortId: id, campaignId: `c_${id}`, contributorPubkey: contributor, workUrl: `https://x.com/ada/status/${id.replace(/\D/g, "")}`, status });
  }

  it("is null for a wallet without a row or without a name", async () => {
    expect(await publicProfile(ME, conn)).toBeNull();
    await dismissPrompt({ pubkey: ME }, conn);
    expect(await publicProfile(ME, conn)).toBeNull();
  });

  it("returns the public fields, the X link and approved work and payouts, never a contact field", async () => {
    await saveProfile(FULL, { pubkey: ME }, conn);
    await conn.insert(xAccounts).values({ pubkey: ME, xUserId: "1234567890" });
    await submission("s1", ME, "paid");
    await submission("s2", ME, "decided");
    await submission("s3", ME, "rejected");
    await submission("s4", ME, "pending");
    await submission("s5", OTHER, "paid");
    await conn.insert(payouts).values([
      { id: "p1", submissionId: "s1", amount: "5", status: "released", releaseTxHash: "a".repeat(64), releasedAt: new Date() },
      { id: "p2", submissionId: "s2", amount: "5", status: "approved" },
      { id: "p5", submissionId: "s5", amount: "5", status: "released", releaseTxHash: "b".repeat(64), releasedAt: new Date() },
    ]);

    const p = await publicProfile(ME, conn);
    expect(p).not.toBeNull();
    expect(Object.keys(p ?? {}).sort()).toEqual([
      "approvedCount",
      "bio",
      "displayName",
      "funded",
      "fundedCount",
      "paidAmount",
      "payoutCount",
      "payouts",
      "pubkey",
      "submissions",
      "xUrl",
    ]);
    expect(p).toMatchObject({ approvedCount: 2, payoutCount: 1, paidAmount: "5.0000000" });
    expect(p).toMatchObject({ displayName: "Ada", bio: FULL.bio, xUrl: "https://x.com/i/user/1234567890" });
    expect(p?.submissions.map((s) => s.workUrl).sort()).toEqual(["https://x.com/ada/status/1", "https://x.com/ada/status/2"]);
    expect(p?.payouts).toEqual([expect.objectContaining({ releaseTxHash: "a".repeat(64), campaignSlug: "launch-week" })]);
    const json = JSON.stringify(p);
    expect(json).not.toContain("ada_writes");
    expect(json).not.toContain("Izmir");
    expect(json).not.toContain('"TR"');
  });

  it("counts every approved post and payout past the listed ones, and shows payouts net of fee", async () => {
    await saveProfile({ displayName: "Ada" }, { pubkey: ME }, conn);
    for (let i = 1; i <= 52; i++) {
      await submission(`s${i}`, ME, "paid");
      await conn.insert(payouts).values({ id: `p${i}`, submissionId: `s${i}`, amount: "5", status: "released", releaseTxHash: String(i).padStart(64, "0"), releasedAt: new Date() });
    }
    const p = await publicProfile(ME, conn);
    expect(p?.submissions).toHaveLength(50);
    expect(p?.payouts).toHaveLength(50);
    expect(p).toMatchObject({ approvedCount: 52, payoutCount: 52, paidAmount: "260.0000000" });
    const html = renderToStaticMarkup((await PublicProfilePage({ params: Promise.resolve({ pubkey: ME }) })) as ReactElement);
    expect(html).toContain(">52<");
    // 5 USDC leaves the escrow, 4.985 arrives; 260 in total arrives as 259.22.
    expect(html).toContain("+4.985");
    expect(html).toContain("259.22");
  });

  it("leaves a post removed from X out of the approved list and its count; its payout stays counted", async () => {
    await saveProfile({ displayName: "Ada" }, { pubkey: ME }, conn);
    await submission("s1", ME, "paid");
    await submission("s2", ME, "decided");
    await conn.insert(payouts).values({ id: "p1", submissionId: "s1", amount: "5", status: "released", releaseTxHash: "a".repeat(64), releasedAt: new Date() });
    await conn.update(submissions).set({ postRemovedAt: new Date() }).where(eq(submissions.id, "s1"));
    const p = await publicProfile(ME, conn);
    expect(p?.submissions.map((s) => s.workUrl)).toEqual(["https://x.com/ada/status/2"]);
    expect(p).toMatchObject({ approvedCount: 1, payoutCount: 1 });
    const html = renderToStaticMarkup((await PublicProfilePage({ params: Promise.resolve({ pubkey: ME }) })) as ReactElement);
    expect(html).not.toContain("https://x.com/ada/status/1");
  });

  it("has no X link when no account is connected", async () => {
    await saveProfile({ displayName: "Ada" }, { pubkey: ME }, conn);
    expect((await publicProfile(ME, conn))?.xUrl).toBeNull();
  });
});

describe("/u/[pubkey]", () => {
  async function render(pubkey: string): Promise<string> {
    const tree = (await PublicProfilePage({ params: Promise.resolve({ pubkey }) })) as ReactElement;
    return renderToStaticMarkup(tree);
  }

  it("shows the name and bio, and neither the Telegram handle nor the city", async () => {
    await saveProfile(FULL, { pubkey: ME }, conn);
    const html = await render(ME);
    expect(html).toContain("Ada");
    expect(html).toContain(FULL.bio);
    expect(html).not.toContain("ada_writes");
    expect(html).not.toContain("Izmir");
  });

  it("is not found for a skipped prompt, an unknown wallet or a malformed key", async () => {
    await dismissPrompt({ pubkey: ME }, conn);
    await expect(render(ME)).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(render(OTHER)).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(render("not-a-key")).rejects.toThrow("NEXT_NOT_FOUND");
  });
});

describe("/api/profile", () => {
  it("answers 401 without a session", async () => {
    expect((await call("PUT", FULL)).status).toBe(401);
    expect((await call("POST", { action: "later" })).status).toBe(401);
  });

  it("saves the session wallet's row even when the body names another wallet", async () => {
    as(ME);
    const res = await call("PUT", { ...FULL, pubkey: OTHER });
    expect(res.status).toBe(200);
    expect(await row(OTHER)).toBeNull();
    expect(await row(ME)).toMatchObject({ displayName: "Ada", telegram: "ada_writes" });
    expect(await getOwnProfile(ME, conn)).toMatchObject({ telegram: "ada_writes", city: "Izmir" });
  });

  it("answers 400 with the field issues", async () => {
    as(ME);
    const res = await call("PUT", { displayName: "", telegram: "x" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { details: { issues: Array<{ path: string[] }> } };
    expect(body.details.issues.map((i) => i.path[0]).sort()).toEqual(["displayName", "telegram"]);
    expect(await row(ME)).toBeNull();
  });

  it("records Later once and refuses any other action", async () => {
    as(ME);
    expect((await call("POST", { action: "later" })).status).toBe(200);
    expect(await row(ME)).toMatchObject({ displayName: null });
    expect((await call("POST", { action: "delete" })).status).toBe(400);
  });

  it("rate limits writes per session wallet", async () => {
    as(ME);
    for (let i = 0; i < 20; i++) expect((await call("PUT", FULL)).status).toBe(200);
    expect((await call("PUT", FULL)).status).toBe(429);
  });
});

describe("profileTabOf", () => {
  it("opens the named tab, Settings for a settings outcome, else Overview", () => {
    expect(profileTabOf({})).toBe("overview");
    expect(profileTabOf({ tab: "submissions" })).toBe("submissions");
    expect(profileTabOf({ tab: "settings" })).toBe("settings");
    expect(profileTabOf({ tab: "nope" })).toBe("overview");
    expect(profileTabOf({ tab: ["settings"] })).toBe("overview");
    // The first sign-in goes to /welcome now: a stray `next` opens nothing special.
    expect(profileTabOf({ next: "/c/x" } as { tab?: unknown })).toBe("overview");
    expect(profileTabOf({ x: "connected" })).toBe("settings");
    expect(profileTabOf({ erased: "1" })).toBe("settings");
    expect(settingsSectionOf({})).toBe("profile");
    expect(settingsSectionOf({ section: "wallet" })).toBe("wallet");
    expect(settingsSectionOf({ section: "nope" })).toBe("profile");
    expect(settingsSectionOf({ section: "profile", x: "connected" })).toBe("connections");
    expect(settingsSectionOf({ erased: "1" })).toBe("privacy");
    expect(settingsPath("profile")).toBe("/profile?tab=settings");
    expect(settingsPath("privacy")).toBe("/profile?tab=settings&section=privacy");
    // The outcome is only shown on Settings, so it wins over a named tab.
    expect(profileTabOf({ tab: "submissions", x: "connected" })).toBe("settings");
    expect(profileTabOf({ tab: "overview", erased: "1" })).toBe("settings");
  });

  it("links Overview as the bare hub", () => {
    expect(profileTabPath("overview")).toBe("/profile");
    expect(profileTabPath("submissions")).toBe("/profile?tab=submissions");
  });
});

describe("avatarTiles", () => {
  it("draws nine tiles, the same for the same wallet and different for another, always with yellow", () => {
    const a = avatarTiles(ME);
    expect(a).toHaveLength(9);
    expect(avatarTiles(ME)).toEqual(a);
    expect(avatarTiles(OTHER)).not.toEqual(a);
    for (let i = 0; i < 40; i++) {
      const tiles = avatarTiles(Keypair.random().publicKey());
      expect(tiles.some((t) => t.ground === "#fdda24" || t.ink === "#fdda24")).toBe(true);
      for (const t of tiles) expect(t.ink).not.toBe(t.ground);
    }
  });
});

describe("profileView", () => {
  let n = 0;
  async function campaign(fields: Partial<typeof campaigns.$inferInsert> = {}): Promise<string> {
    const id = `c_v${++n}`;
    await conn.insert(campaigns).values({
      id,
      slug: `view-${n}`,
      title: `View ${n}`,
      brief: "A brief long enough to pass validation.",
      rewardAmount: "5",
      budget: "100",
      deadlineAt: new Date(Date.now() + 86_400_000),
      fundedAt: new Date(),
      funderPubkey: "G_FUNDER",
      disputeResolverPubkey: "G_DR",
      ...fields,
    });
    return id;
  }

  async function submit(id: string, url: string, at: Date, status: typeof submissions.$inferInsert.status = "pending"): Promise<void> {
    await conn.insert(submissions).values({ id, shortId: id, campaignId: await campaign(), contributorPubkey: ME, workUrl: url, status, submittedAt: at });
  }

  it("links the connected X account by its ID and never reads a handle from a submitted link", async () => {
    await submit("s_a", "https://x.com/someone_else/status/2", new Date("2026-11-02T00:00:00Z"), "decided");
    expect((await profileView(ME, conn)).xUrl).toBeNull();
    await conn.insert(xAccounts).values({ pubkey: ME, xUserId: "42" });
    const v = await profileView(ME, conn);
    expect(v.xUrl).toBe("https://x.com/i/user/42");
    expect(Object.keys(v)).not.toContain("xHandle");
    expect(await profileHeader(ME, conn)).toEqual({ pubkey: ME, displayName: null, xUrl: "https://x.com/i/user/42" });
  });

  it("says where each approved post stands: only a payout under way is promised", async () => {
    const past = new Date(Date.now() - 86_400_000);
    const cases = [
      ["waiting", await campaign({ prizes: ["5"], deadlineAt: past }), "decided"],
      ["eligible", await campaign({ prizes: ["5"] }), "decided"],
      ["no-prize", await campaign({ prizes: ["5"], closedAt: past }), "decided"],
      ["unpaid", await campaign({ closedAt: past }), "decided"],
      ["settled", await campaign(), "decided"],
      ["waiting", await campaign(), "decided"],
    ] as const;
    for (const [i, [, campaignId, status]] of cases.entries()) {
      await conn.insert(submissions).values({ id: `st_${i}`, shortId: `st_${i}`, campaignId, contributorPubkey: ME, workUrl: `https://x.com/ada/status/3${i}`, status, submittedAt: new Date(Date.now() - i * 1000) });
    }
    await conn.insert(payouts).values([
      { id: "p_st", submissionId: "st_0", amount: "5", place: 1, status: "approved" },
      { id: "p_settled", submissionId: "st_4", amount: "5", status: "failed" },
    ]);
    const v = await profileView(ME, conn);
    expect(v.submissions.map((s) => s.standing)).toEqual(cases.map(([standing]) => standing));
    expect(v.submissions.every((s) => s.payout === null)).toBe(true);
  });

  it("leaves unlisted campaigns out of the approved posts, the payouts and the earnings", async () => {
    const listed = await campaign();
    const unlisted = await campaign({ unlistedAt: new Date() });
    await conn.insert(submissions).values([
      { id: "s_l", shortId: "s_l", campaignId: listed, contributorPubkey: ME, workUrl: "https://x.com/ada/status/21", status: "paid" },
      { id: "s_u", shortId: "s_u", campaignId: unlisted, contributorPubkey: ME, workUrl: "https://x.com/ada/status/22", status: "paid" },
    ]);
    await conn.insert(payouts).values([
      { id: "p_l", submissionId: "s_l", amount: "5", status: "released", releaseTxHash: "e".repeat(64), releasedAt: new Date() },
      { id: "p_u", submissionId: "s_u", amount: "7", status: "released", releaseTxHash: "f".repeat(64), releasedAt: new Date() },
    ]);
    const v = await profileView(ME, conn);
    expect(v.submissions.map((s) => s.workUrl)).toEqual(["https://x.com/ada/status/21"]);
    expect(v.payouts.map((p) => p.releaseTxHash)).toEqual(["e".repeat(64)]);
    expect(v).toMatchObject({ approvedCount: 1, payoutCount: 1, paidAmount: "5.0000000" });
  });

  it("counts the listed campaigns the wallet funded that reached funded or later, with their payouts", async () => {
    const open = await campaign({ funderPubkey: ME });
    const closed = await campaign({ funderPubkey: ME, closedAt: new Date() });
    await campaign({ funderPubkey: ME, fundedAt: null });
    await campaign({ funderPubkey: ME, unlistedAt: new Date() });
    await campaign({ funderPubkey: OTHER });
    await conn.insert(submissions).values({ id: "s_f", shortId: "s_f", campaignId: open, contributorPubkey: OTHER, workUrl: "https://x.com/bo/status/9", status: "paid" });
    await conn.insert(payouts).values({ id: "p_f", submissionId: "s_f", amount: "5", status: "released", releaseTxHash: "c".repeat(64), releasedAt: new Date() });

    const v = await profileView(ME, conn);
    expect(v.fundedCount).toBe(2);
    expect(v.funded.map((c) => c.slug).sort()).toEqual([`view-${open.slice(3)}`, `view-${closed.slice(3)}`].sort());
    expect(v.funded.find((c) => c.slug === `view-${open.slice(3)}`)).toMatchObject({ paid: 1, closedAt: null });
    expect(v.funded.find((c) => c.slug === `view-${closed.slice(3)}`)?.closedAt).toBeInstanceOf(Date);
    // OTHER was paid from ME's campaign: the payout is OTHER's, the funded campaign ME's.
    expect(await profileView(OTHER, conn)).toMatchObject({ payoutCount: 1, fundedCount: 1, approvedCount: 1 });
  });

  it("gives each approved post its released payout, and none while the payout is pending", async () => {
    await submit("s1", "https://x.com/ada/status/11", new Date("2026-11-02T00:00:00Z"), "paid");
    await submit("s2", "https://x.com/ada/status/12", new Date("2026-11-03T00:00:00Z"), "decided");
    await conn.insert(payouts).values([
      { id: "p1", submissionId: "s1", amount: "10", status: "released", releaseTxHash: "d".repeat(64), releasedAt: new Date() },
      { id: "p2", submissionId: "s2", amount: "10", status: "approved" },
    ]);
    const v = await profileView(ME, conn);
    expect(v.submissions.map((s) => [s.workUrl, s.payout?.releaseTxHash ?? null])).toEqual([
      ["https://x.com/ada/status/12", null],
      ["https://x.com/ada/status/11", "d".repeat(64)],
    ]);
    expect(v).toMatchObject({ approvedCount: 2, payoutCount: 1, paidAmount: "10.0000000", displayName: null });
  });
});

describe("identity card and hub pages", () => {
  const renderU = async (pubkey: string) => renderToStaticMarkup((await PublicProfilePage({ params: Promise.resolve({ pubkey }) })) as ReactElement);
  const renderHub = async (tab?: string) => renderToStaticMarkup((await ProfilePage({ searchParams: Promise.resolve(tab ? { tab } : {}) })) as ReactElement);
  const renderWelcome = async (params: Record<string, string> = {}) => renderToStaticMarkup((await WelcomePage({ searchParams: Promise.resolve(params) })) as ReactElement);
  const short = (k: string) => `${k.slice(0, 4)}…${k.slice(-4)}`;

  it("promises the name only where it is shown: the public page, not a reviewer or a funder", async () => {
    as(ME);
    // Review is blind and the funder's board lists wallets, so neither ever sees a display name.
    for (const html of [await renderWelcome(), await renderWelcome({ step: "done" }), await renderHub("settings")]) {
      expect(html).not.toMatch(/(reviewers|funders)[^.<"]*see/i);
      expect(html).toContain("public page");
    }
  });

  it("the X step keeps where the visitor was going on the way to X", () => {
    const html = renderToStaticMarkup(createElement(ConnectX, { wallet: ME, next: "/c/launch-1#submit" }));
    expect(html).toContain(`href="/api/x/connect?slug=welcome&amp;wallet=${ME}&amp;next=%2Fc%2Flaunch-1%23submit"`);
  });

  it("the last step leads back to the campaign the visitor came from, in whatever tab it opens", async () => {
    as(ME);
    const html = await renderWelcome({ step: "done", next: "/c/launch-1#submit" });
    expect(html).toContain('href="/c/launch-1#submit"');
    expect(html).toContain("Continue where you were");
    expect(await renderWelcome({ step: "done" })).toContain("Browse open campaigns");
  });

  it("explains a return to another browser to a visitor who is signed out there", async () => {
    const said = "X brought you back in a different browser or after more than 10 minutes, so nothing is connected yet.";
    expect(await renderWelcome({ step: "x", x: "elsewhere" })).toContain(said);
    expect(renderToStaticMarkup((await ProfilePage({ searchParams: Promise.resolve({ tab: "settings", x: "elsewhere" }) })) as ReactElement)).toContain(said);
    expect(await renderWelcome({})).not.toContain(said);
  });

  it("keeps the way out of the welcome on a phone's screen: the wordmark waits for a wider one", async () => {
    as(ME);
    const html = await renderWelcome();
    const header = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
    expect(header).toContain("Skip setup");
    // The mark alone below `sm`, the mark with the wordmark from `sm` up, as in the other two headers.
    expect(header).toMatch(/<span class="sm:hidden"><span[^>]*><svg/);
    expect(header).toMatch(/<span class="hidden sm:inline">/);
  });

  it("shows a new named wallet one friendly line and a way in: no zeros, no stats row, no empty stub", async () => {
    await saveProfile({ displayName: "Ada" }, { pubkey: ME }, conn);
    const html = await renderU(ME);
    expect(html).toContain("Browse open bounties");
    expect(html).toContain('href="/explore"');
    expect(html).not.toMatch(/>0</);
    expect(html).not.toContain("<dl");
    expect(html).not.toContain("Earned on Proofwork");
    expect(html).toContain("Copy link");
  });

  it("shows only the counts that are not zero, and the stub with the latest payouts once paid", async () => {
    await saveProfile({ displayName: "Ada" }, { pubkey: ME }, conn);
    await conn.insert(campaigns).values({
      id: "c_f",
      slug: "funded-one",
      title: "Funded one",
      brief: "A brief long enough to pass validation.",
      rewardAmount: "5",
      budget: "100",
      deadlineAt: new Date(Date.now() + 86_400_000),
      fundedAt: new Date(),
      closedAt: new Date(),
      remainderTxHash: "9".repeat(64),
      funderPubkey: ME,
      disputeResolverPubkey: "G_DR",
    });
    let html = await renderU(ME);
    expect(html).toContain("Campaigns funded");
    expect(html).not.toContain("Approved posts");
    expect(html).not.toContain("Earned on Proofwork");
    expect(html).toContain("budget");
    expect(html).toContain("Closed · remainder returned");
    expect(html).not.toContain("in escrow");

    for (const i of [1, 2, 3, 4]) {
      await conn.insert(campaigns).values({
        id: `c_p${i}`,
        slug: `paid-${i}`,
        title: `Paid ${i}`,
        brief: "A brief long enough to pass validation.",
        rewardAmount: "5",
        budget: "100",
        deadlineAt: new Date(Date.now() + 86_400_000),
        fundedAt: new Date(),
        funderPubkey: OTHER,
        disputeResolverPubkey: "G_DR",
      });
      await conn.insert(submissions).values({ id: `s_p${i}`, shortId: `s_p${i}`, campaignId: `c_p${i}`, contributorPubkey: ME, workUrl: `https://x.com/ada/status/${i}`, status: "paid" });
      await conn.insert(payouts).values({ id: `p_p${i}`, submissionId: `s_p${i}`, amount: "5", status: "released", releaseTxHash: String(i).repeat(64), releasedAt: new Date(Date.UTC(2026, 10, i)) });
    }
    html = await renderU(ME);
    expect(html).toContain("Earned on Proofwork");
    const stub = html.slice(html.indexOf('aria-label="Latest payouts"'));
    const ledger = stub.slice(0, stub.indexOf("</ul>"));
    // The three newest, by their transactions; the oldest is only in the full ledger below.
    expect(ledger).toContain("444444");
    expect(ledger).toContain("222222");
    expect(ledger).not.toContain("111111");
    expect(html).toContain('aria-label="Payouts"');
  });

  it("says that a funded campaign has no payouts yet only until it is closed", async () => {
    await saveProfile({ displayName: "Ada" }, { pubkey: ME }, conn);
    await conn.insert(campaigns).values({
      id: "c_f", slug: "funded-one", title: "Funded one", brief: "A brief long enough to pass validation.", rewardAmount: "5", budget: "100",
      deadlineAt: new Date(Date.now() - 86_400_000), fundedAt: new Date(), funderPubkey: ME, disputeResolverPubkey: "G_DR",
    });
    expect(await renderU(ME)).toContain("<span>No payouts yet</span>");
    await conn.update(campaigns).set({ closedAt: new Date() });
    const closed = await renderU(ME);
    expect(closed).toContain("<span>No payouts</span>");
    expect(closed).not.toContain("No payouts yet");
  });

  it("shows the owner of an unnamed wallet how to turn the page on; everyone else gets a 404", async () => {
    await dismissPrompt({ pubkey: ME }, conn);
    await expect(renderU(ME)).rejects.toThrow("NEXT_NOT_FOUND");
    as(OTHER);
    await expect(renderU(ME)).rejects.toThrow("NEXT_NOT_FOUND");
    as(ME);
    const html = await renderU(ME);
    expect(html).toContain("not live yet");
    expect(html).toContain(short(ME));
    expect(html).toContain('href="/profile?tab=settings"');
  });

  it("names the wallet in the tab and to search engines only once its page is on", async () => {
    const meta = (pubkey: string) => publicMetadata({ params: Promise.resolve({ pubkey }) });
    expect(await meta(ME)).toEqual({ title: "Profile not found" });
    as(ME);
    expect(await meta(ME)).toEqual({ title: "Your public page", robots: { index: false } });
    await saveProfile({ displayName: "Ada" }, { pubkey: ME }, conn);
    const named = await meta(ME);
    expect(named).toMatchObject({ title: "Ada", description: "Ada on Proofwork: approved work and USDC payouts on Stellar testnet." });
    expect(named).not.toHaveProperty("robots");
  });

  it("says X connected, never a handle from a submitted link, and links the account by its ID", async () => {
    await saveProfile({ displayName: "Ada" }, { pubkey: ME }, conn);
    await conn.insert(xAccounts).values({ pubkey: ME, xUserId: "42", connectedAt: new Date(Date.now() - 60_000) });
    await conn.insert(campaigns).values({
      id: "c_x",
      slug: "x-card",
      title: "X card",
      brief: "A brief long enough to pass validation.",
      rewardAmount: "5",
      budget: "100",
      deadlineAt: new Date(Date.now() + 86_400_000),
      fundedAt: new Date(),
      funderPubkey: "G_FUNDER",
      disputeResolverPubkey: "G_DR",
    });
    await conn.insert(submissions).values({ id: "s_x", shortId: "s_x", campaignId: "c_x", contributorPubkey: ME, workUrl: "https://x.com/ada_writes/status/77", status: "decided" });
    const html = await renderU(ME);
    expect(html).toContain("X connected");
    // X's own badge is called "Verified"; the app only knows that the wallet connected the account.
    expect(html).not.toMatch(/X verified/i);
    expect(html).not.toContain("@ada_writes");
    expect(html).toContain('href="https://x.com/i/user/42"');
    expect(html).toContain(short(ME));
    expect(html).toContain("Payout not released yet");
  });

  it("opens the hub on Overview with the card, and each tab is a linkable URL", async () => {
    as(ME);
    let html = await renderHub();
    expect(html).toContain(short(ME));
    expect(html).toContain("Finish setting up your account");
    expect(html).toContain('href="/welcome?step=name&amp;next=%2Fprofile"');
    // The tabs come right after the one-line header on every tab, so they never move.
    expect(html.indexOf('aria-label="Account"')).toBeLessThan(html.indexOf("Finish setting up"));
    expect(html).toMatch(/<a href="\/profile"[^>]*aria-current="page"[^>]*>Overview/);
    expect(html).toContain('href="/profile?tab=submissions"');
    await saveProfile({ displayName: "Ada" }, { pubkey: ME }, conn);
    html = await renderHub();
    expect(html).toContain(`href="/u/${ME}"`);
    expect(html).toContain("View public page");
    html = await renderHub("settings");
    expect(html).toMatch(/<a href="\/profile\?tab=settings"[^>]*aria-current="page"/);
    expect(html).toContain('href="/profile?tab=settings&amp;section=privacy"');
  });
});
