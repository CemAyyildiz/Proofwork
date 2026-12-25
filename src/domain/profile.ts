/**
 * Pure rules shared by the profile service, the profile page and its form.
 * No I/O.
 */

/** ISO 3166-1 alpha-2, every officially assigned code. The form names them with `Intl.DisplayNames`. */
export const COUNTRY_CODES: readonly string[] = (
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ " +
  "BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
  "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ " +
  "DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR " +
  "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU " +
  "ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ " +
  "LA LB LC LI LK LR LS LT LU LV LY " +
  "MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ " +
  "NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA " +
  "RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ " +
  "TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW"
).split(" ");

const COUNTRY_SET = new Set(COUNTRY_CODES);

export function isCountryCode(v: string): boolean {
  return COUNTRY_SET.has(v);
}

/** A Telegram username, trimmed: an optional `@`, then 5–32 characters that start with a letter, end with a letter or digit, and hold letters, digits and underscores. */
export const TELEGRAM_SOURCE = "@?[A-Za-z][A-Za-z0-9_]{3,30}[A-Za-z0-9]";
export const TELEGRAM_PATTERN = new RegExp(`^${TELEGRAM_SOURCE}$`);

export const PROFILE_LIMITS = { displayName: 40, bio: 160, city: 60 } as const;

/**
 * Where the profile prompt sends the visitor back to: a path on this site, or
 * `/`. Refuses protocol-relative (`//host`) and backslash spellings, which
 * browsers read as another host, and anything with control characters.
 */
export function safeNext(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > 2048) return "/";
  if (!raw.startsWith("/") || raw.startsWith("//")) return "/";
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return "/";
  // Dot segments can normalize into `//host` (`/.//evil.com`): judge the path the browser will actually use.
  let url: URL;
  try {
    url = new URL(raw, "http://x");
  } catch {
    return "/";
  }
  if (url.origin !== "http://x" || url.pathname.startsWith("//")) return "/";
  return url.pathname + url.search + url.hash;
}

/** The public profile page of a wallet. */
export function profilePath(pubkey: string): string {
  return `/u/${pubkey}`;
}

/** The profile hub's tabs, in order. */
export const PROFILE_TABS = ["overview", "submissions", "settings"] as const;
export type ProfileTab = (typeof PROFILE_TABS)[number];

/** A tab's own URL. Overview is the bare `/profile`. */
export function profileTabPath(tab: ProfileTab): string {
  return tab === "overview" ? "/profile" : `/profile?tab=${tab}`;
}

/** The settings tab's sections, in order. Each is its own URL, so one shows at a time. */
export const SETTINGS_SECTIONS = ["profile", "connections", "wallet", "privacy"] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

/** What each settings section is called, on the settings pages and wherever a text sends someone there. */
export const SETTINGS_TITLES: Record<SettingsSection, string> = {
  profile: "Profile",
  connections: "Connections",
  wallet: "Wallet and sessions",
  privacy: "Privacy and data",
};

/** A settings section's own URL. Profile is the bare settings tab. */
export function settingsPath(section: SettingsSection): string {
  return section === "profile" ? profileTabPath("settings") : `${profileTabPath("settings")}&section=${section}`;
}

/**
 * Which tab `/profile` opens on. A visit that carries a settings outcome (the
 * X connect result, the erase confirmation) opens Settings, whatever `tab`
 * says, since that is the only place the outcome is shown. Otherwise a known
 * `tab` wins, and anything else opens Overview.
 */
export function profileTabOf(params: { tab?: unknown; x?: unknown; erased?: unknown }): ProfileTab {
  if (params.x !== undefined || params.erased !== undefined) return "settings";
  return PROFILE_TABS.find((t) => t === params.tab) ?? "overview";
}

/** Which settings section shows: the one an outcome belongs to, else a known `section`, else Profile. */
export function settingsSectionOf(params: { section?: unknown; x?: unknown; erased?: unknown }): SettingsSection {
  if (params.x !== undefined) return "connections";
  if (params.erased !== undefined) return "privacy";
  return SETTINGS_SECTIONS.find((s) => s === params.section) ?? "profile";
}

/** The welcome flow's steps, in order. */
export const WELCOME_STEPS = ["name", "x", "done"] as const;
export type WelcomeStep = (typeof WELCOME_STEPS)[number];

/** A welcome step's URL, carrying where the visitor goes once it is over. */
export function welcomePath(step: WelcomeStep, next: string): string {
  const q = new URLSearchParams({ step });
  if (next !== "/") q.set("next", next);
  return `/welcome?${q.toString()}`;
}

/**
 * Which welcome step shows. An X connect outcome lands on the X step, which
 * shows it. A named step wins otherwise. With none named, a wallet that
 * already has a name starts at X.
 */
export function welcomeStepOf(params: { step?: unknown; x?: unknown }, named: boolean): WelcomeStep {
  if (params.x !== undefined) return "x";
  const chosen = WELCOME_STEPS.find((s) => s === params.step);
  if (chosen) return chosen;
  return named ? "x" : "name";
}

/** The welcome flow, sent from wherever the visitor signed in. */
export function promptPath(current: string): string {
  return `/welcome?next=${encodeURIComponent(current)}`;
}

/** Where a fresh sign-in goes: the welcome flow, carrying the full current location, or nowhere (null) when no welcome is due or it is already shown. */
export function promptTarget(needsProfile: boolean, pathname: string, search: string, hash: string): string | null {
  if (!needsProfile || pathname === "/welcome") return null;
  return promptPath(pathname + search + hash);
}
