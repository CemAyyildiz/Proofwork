# Proofwork

**Human-verified bounties, settled on Stellar.**

[![Live app](https://img.shields.io/badge/live-proofwork.online-0b7a4b)](https://proofwork.online)
![Network](https://img.shields.io/badge/network-Stellar%20mainnet%20%2B%20testnet-1f2937)
![Escrow](https://img.shields.io/badge/escrow-Trustless%20Work%20v1-1f2937)
![Program](https://img.shields.io/badge/Stellar%20Instawards-T%C3%BCrkiye%20chapter-1f2937)
[![License](https://img.shields.io/badge/license-MIT-1f2937)](LICENSE)

A project funds a campaign budget into a [Trustless Work](https://trustlesswork.com) escrow. Contributors complete a task on X and submit the link to their post. A human reviewer checks every submission against a written six-signal rubric, and each decision is written to the Stellar ledger with a reason code and a hash of the full record. A pass makes a post eligible. After the deadline the team picks the winners among the passes, and each prize is paid in USDC straight from the escrow. What is left goes back to the funder when the campaign closes.

The funder signs every release. Nothing on Proofwork's server can release or withdraw a budget. What is left after the close is returned with Proofwork's resolver key, kept in a wallet outside the server ([who can move the money](#who-can-move-the-money)).

---

## Contents

- [Status](#status)
- [How it works](#how-it-works)
- [Profiles and data](#profiles-and-data)
- [Architecture](#architecture)
- [Review rubric](#review-rubric)
- [On-chain evidence](#on-chain-evidence)
- [Verify a decision yourself](#verify-a-decision-yourself)
- [Customer development](#customer-development)
- [Security](#security)
- [Known limits](#known-limits)
- [Roadmap](#roadmap)
- [Getting started](#getting-started)
- [Deployment](#deployment)
- [When something breaks](#when-something-breaks)
- [Project layout](#project-layout)
- [License](#license)

---

## Status

Built during the Stellar Instawards sprint, Stellar Türkiye chapter. Live on **Stellar mainnet** at **[proofwork.online](https://proofwork.online)** since 2026-11-25, with real USDC. The testnet build stays at [testnet.proofwork.online](https://testnet.proofwork.online).

| Month | Scope | Status |
|---|---|---|
| 1 · Sep 2026 | Escrow and submission, review layer with on-chain decisions, one campaign run end to end by Proofwork | Delivered |
| 2 · Oct 1 – Nov 1, 2026 | Campaigns run by other teams: funder access approved in the app, X account verification, multi-account warnings, rubric v2, team interviews, a pilot campaign | Built and live since 2026-10-21; decisions are scored and recorded as rubric v2 since 2026-11-06. SubRosa's integration (sealed dual review) merged on 2026-11-07 as an experiment; a script ran its rounds on testnet |
| 3 · Nov 7 – Dec 7, 2026 | Mainnet launch, campaigns on mainnet, rubric v3 and pricing | Mainnet live since 2026-11-25, launch campaign run end to end. Stellar Builder Day İzmir campaign run on mainnet (funded by Proofwork). Winners by place, built from the event's feedback ([evidence](#on-chain-evidence)). Open: a campaign funded by another team, rubric v3, pricing |

**Month 2 at a glance**

- **Funder access in the app.** A team connects a wallet and asks for funder access in the app. The operator approves or rejects the request on `/admin`. Every grant and revocation goes into an append-only access log. Each funder is capped on open campaigns and total budget, and its wallet's USDC trustline and balance are checked before it can fund.
- **X account verification.** Contributors connect X (OAuth 2.0 with PKCE, read-only scopes). The app accepts only a post written by the contributor's connected account, checked by post ID through the X API. From the X sign-in it keeps the account ID and when it was connected, nothing else.
- **Multi-account warning.** The reviewer sees how many other submissions in the same campaign come from wallets first funded by the same Stellar account. Friendbot and other public faucets don't count.
- **End-to-end live run** on proofwork.online (then on testnet) on 2026-10-29: new wallets, access request through payout in the app's pages; only the operator's reviewer role came from a script ([below](#month-2--live-run-on-proofworkonline-2026-10-29)).

- **Rubric v2.** The six signals and the gate stay. v2 adds guidance where Month 2 changed what the app checks before a reviewer sees a post, and every decision now records the rubric it was scored under ([Review rubric](#review-rubric)).
- **Team path.** The full path a team takes was [rehearsed](#month-2--team-path-rehearsal-2026-10-13) with a funder wallet that never had a role. SubRosa built its sealed dual review into Proofwork as an experiment; it was merged on 2026-11-07, and a script ran its rounds on testnet ([Experimental: sealed dual review](#experimental-sealed-dual-review)).

---

## How it works

| Step | Who signs | What happens on-chain |
|---|---|---|
| Request funder access | Team wallet (login only) | Nothing; the operator approves on `/admin`, and the grant is logged |
| Create campaign, deploy escrow | Funder wallet | Multi-release escrow deployed with a "campaign close" milestone; the prize for each place is fixed at creation and shown before anyone posts |
| Fund budget | Funder wallet | USDC moves into the escrow contract |
| Connect X, submit work | Contributor wallet (login only) | Nothing; the link is stored only if X says the connected account wrote the post ([rules](#what-a-contributor-can-submit)) |
| Review | Reviewer wallet (login only) | One `manage_data` + `memo_hash` transaction per decision, sent from the decision ledger account |
| Re-review (once) | Contributor requests, reviewer decides | A second decision under ledger key `pw:<id>:a1`, linked to the first by hash |
| Pick winners (after the deadline) | Funder selects, platform keys sign | One milestone per place given, description `<shortId> #<place> https://x.com/i/status/<post ID>`, paying that place's prize; marked delivered and approved |
| Release | Funder wallet | One transaction per milestone; USDC goes to the contributor |
| Close (after the deadline) | Funder wallet, then dispute resolver | Close milestone disputed; the resolver returns the remainder, including prizes not given, to the funder, less the 0.3% protocol fee |

### What a contributor can submit

- **Their own post.** The post must be public and written by the X account connected to the wallet. A repost is refused. A reply or a quote post is allowed.
- **Once per campaign.** One wallet and one X account hold one place in a campaign, and a post is accepted once across all campaigns. X gives an edited post a new ID; all versions count as the same post.
- **With a wallet that can take the prize.** It needs a USDC trustline with room for the campaign's largest prize when the post is submitted, and again when the prize is given and released.
- **Within limits.** 20 tries in 24 hours per wallet and per X account, refused tries included. The campaign's funder, its resolver and reviewers cannot enter.

If X sends a visitor back in another browser, as phones sometimes do, nothing is connected: the page says so and asks them to connect X there.

### Who can move the money

| Role in the escrow | Who holds the key | What it can do |
|---|---|---|
| Release signer | The funder, in a wallet | Release a payout line that is marked approved. No prize is released without this signature |
| Platform | Proofwork, on the server (platform admin) | Append payout lines, open a dispute |
| Service provider and approver | Proofwork, on the server (platform ops) | Mark a line delivered and approved, open a dispute |
| Dispute resolver | Proofwork, kept in a wallet outside the server | Say where a disputed amount goes |

Nothing on Proofwork's server can release or withdraw a budget. After the close, the resolver key signs the return of what is left, and the app builds that transaction with the funder's wallet as its only destination.

The contract itself does not demand that destination. After the close, the resolver key alone could send what is left somewhere else. Before the close it could do so only together with a server key: the server key opens the dispute, the resolver names the address. A prize that its winner disputes is settled by the resolver alone. Every such step would be public on Stellar. Proofwork uses the resolver key to return money to the funder and to settle a prize in dispute, for nothing else.

### Experimental: sealed dual review

An experiment with Sub Rosa, on Stellar testnet only. It is off by default, refused on mainnet, and not available for new campaigns while it is being reworked.

- **The idea.** Two reviewers answer the same six questions without seeing each other's answers. Their answers are encrypted until a set time in a Sub Rosa `ReceiptOnly` round that holds no money, and Proofwork stores them only after both are opened and the receipt is verified. There is no re-review in such a campaign.
- **The pair is fixed:** Proofwork's founder wallet and the campaign's creator. The creator opens the round. The founder makes the final decision, and in such a campaign the founder wallet, not the creator's, approves and signs the releases.
- **What was shown.** The script `scripts/sub-rosa-testnet-e2e.mts` ran a full round on testnet with accounts made for the run ([evidence](docs/evidence/sub-rosa-sealed-dual-review-testnet.json)). The flow in the app's own pages has not been completed yet.
- **When a round never finishes.** After the deadline, a post whose round expired no longer holds up the campaign. A post that never had a round stops doing so seven days after the deadline.

[The integration guide](docs/sub-rosa-sealed-dual-review.txt) has the details and the limits.

---

## Profiles and data

- **Profile.** One wallet is one account. A display name and a short bio make a public page at `/u/<wallet>` with the wallet's approved posts, its payouts and the listed campaigns it funded. Telegram, city and country are optional and stay private.
- **What is stored.** [`/data`](https://proofwork.online/data) lists every kind of record, why it is kept, who sees it and how to erase it. A test compares the page with the database schema.
- **Export and erase.** Under Settings › Privacy and data a wallet can download its records as a JSON file and erase its profile fields. Submissions, decisions and payouts stay, because decisions and payments are on Stellar.
- **What stays on Stellar.** The link of a post that gets a prize is written into the campaign's escrow contract next to the winner's wallet and the amount, and cannot be removed.
- **A post removed from X.** Every 15 minutes a scheduled job looks up posts that are due. A post X cannot find twice, at least 10 minutes apart, counts as removed: its link leaves Proofwork's pages, it can no longer win, and if its submission was still in review (a re-review included) the contributor may submit another post. A protected or suspended account is not a removal.
- **Blocking.** The operator can block a wallet, with a reason the wallet can read. It can no longer submit, connect X, appeal, review, start a campaign or be given a prize, and its public page is hidden. An X account it has or had connected cannot enter campaigns from another wallet; posts that are already in keep their course. What is already in escrow is not touched: a blocked funder can still release and close.
- **Unlisting.** A campaign can be left out of the public list and the public totals, for example a test run. There is no button for it: it is set by hand in the database. Its page still opens by link, and its escrow, decisions and payouts stay as they are.

---

## Architecture

```
                 ┌──────────────────────── Next.js app (proofwork.online) ────────────────────────┐
 Funder wallet ──┤ /campaigns        request access · create · deploy · fund · approve · release  │
 Contributor  ───┤ /c/<slug>         wallet · USDC trustline · connect X · submit own post URL     │
 Reviewer     ───┤ /review           blind queue · six signals · reason code · one re-review       │
 Anyone       ───┤ /verify/<id>      canonical record, checked in the browser against Stellar       │
 Operator     ───┤ /admin            funder access and reviewers · block · access log              │
                 │                                                                                │
                 │ services (zod at every boundary, role + ownership check on every mutation)     │
                 │   ├─ escrow-ops: intent → submitted → confirmed, idempotency key per write     │
                 │   ├─ EscrowPort ── TrustlessWorkAdapter ──► Trustless Work Core API v1         │
                 │   ├─ DecisionLedger ── @stellar/stellar-sdk ──► Horizon (classic tx)           │
                 │   └─ XPort ── X API v2 (Sign in with X, post-author lookup)                    │
                 │ Postgres: campaigns, submissions, decisions, payouts, escrow ops,              │
                 │   roles, access requests, access log, X accounts                               │
                 └────────────────────────────────────────────────────────────────────────────────┘
                                   │                                   │
                        Soroban escrow contract              decision ledger account
                        (USDC, multi-release)               (manage_data + memo_hash)
                                   └──── Stellar mainnet or testnet ───┘
```

**Key design decisions**

- **One multi-release escrow per campaign.** It is deployed with a single close milestone (Trustless Work v1 needs at least one) and funded once with the whole budget. Milestones are appended after funding, which was verified on testnet in the Week 1 spike.
- **Winners by place.** A new campaign sets one prize per place at creation (at most 10, adding up to no more than the budget). Reviewers only mark posts PASS or FAIL. After the deadline, once every post is decided, the funder gives places to passed posts. The board shows the reviewer's score and note, the questions answered No, a post older than the campaign, wallets with shared funding, X accounts that other wallets had, and blocked wallets. Each place appends one milestone paying its own prize from the stored list, and the funder releases it. A place goes to one post, a post holds one place, and a place cannot be changed once it is given. Passes left without a place are not selected, and prizes not given return with the remainder. Campaigns created before this paid a fixed reward per approved post; they keep working that way.
- **The server prepares, the wallet signs.** The server builds every wallet-signed operation (deploy, fund, release, close). It accepts the signed envelope only if it hashes to exactly what was prepared, so the Trustless Work API key can never submit an arbitrary transaction.
- **Money state comes from the chain.** Every escrow write moves from intent to submitted to confirmed under an idempotency key. It is confirmed only after the escrow is read back and shows the effect, so a write whose reply was lost is picked up and not made twice. The job that checks the posts also looks up a deploy, fund or close that nobody came back to, so the pages ask the funder for the press that records it. Nothing is shown as paid because of a database write alone.
- **Remainder return.** Trustless Work has no time-based auto-return. At the deadline the funder closes the campaign, which disputes the close milestone. The dispute resolver then signs `withdraw-remaining-funds`; the app builds it with the escrow's funder as the only destination. The 0.3% protocol fee is taken here too.
- **One decision per submission.** A decision is claimed in the database before it is committed, so two reviewers deciding at once produce one transaction. A commit whose database write was lost is finished from its own stored record, not made again from new input.
- **Decision record.** Each decision is one classic Stellar transaction. The canonical JSON is stored with the decision and shown on `/verify/<id>`, and its SHA-256 is written on-chain as the memo hash. The transaction sets the data entry and removes it again, so the record lives in the transaction and not on the account (decisions before 2026-12-11 only set it).

| Field | Content |
|---|---|
| `manage_data` key | `pw:<submission id>`; the one-shot re-review writes `pw:<id>:a1` |
| `manage_data` value | `v2\|<PASS or FAIL>\|<reason code>\|<first 16 hex of the record hash>`; decisions scored under rubric v1 start with `v1` |
| `memo_hash` | SHA-256 of the canonical decision JSON |

**Stack:** Next.js (App Router, TypeScript strict) · Postgres + Drizzle · Trustless Work Core API v1 · Stellar Wallets Kit (Varial, formerly Freighter; xBull, Hana, LOBSTR, HOT Wallet; phone wallets over WalletConnect) · `@stellar/stellar-sdk` · X API v2 · Upstash Redis (rate limits) · Vercel · Supabase Postgres (mainnet) and Neon Postgres (testnet).

---

## Review rubric

**Current version: v2.** Before any money moves, a human reviewer answers the same six yes/no questions for every submission. A submission **passes at 4 of 6**. With **3 or fewer** it fails. A pass only makes the submission eligible for a prize: the funder's choice of winners is the final human check.

| # | Signal | What it asks | Fail code |
|---|---|---|---|
| 1 | Account genuine | Real, established account rather than a throwaway | `R01_ACCOUNT` |
| 2 | Content original | Written by this person, not shared with other submissions | `R02_ORIGINAL` |
| 3 | Task actually done | Shows the person really used the product | `R03_TASK` |
| 4 | Follows the brief | Contains everything the brief asked for | `R04_BRIEF` |
| 5 | Single-account check | One person submitting once | `R05_MULTI` |
| 6 | Not spam / farming | A genuine contribution, not reward farming | `R06_SPAM` |

A **PASS** always carries `R00_PASS`. A **FAIL** carries the code of the main failed signal, chosen by the reviewer from the signals that actually failed. Each decision also has a short written note for the contributor. The note and the link of the post are kept by Proofwork and are not part of the hashed record. A contributor can ask for **one re-review** of a rejected submission until the funder closes the campaign. It is recorded under `pw:<id>:a1` and carries the hash of the first decision.

**Every decision records its rubric.** A new decision's canonical record carries `"v":2,"rubric":"v2"`, and its on-chain value starts with `v2`. Decisions made under v1 keep their record exactly as it was written, so their hashes still match; `/verify` shows which rubric a decision used, and the review log export has a `rubric_version` column.

### What changed in v2

Month 1 gave no basis for changing a signal: 2 decisions, both PASS, no FAIL and no planted fakes, so no signal can be shown to miss or over-reject anything. v2 therefore keeps every signal, question, fail text, reason code and the 4-of-6 gate. What changed in Month 2 is what the app checks before a submission reaches the reviewer, and v2 tells the reviewer so.

| Signal | Change | Reason |
|---|---|---|
| 1. Account genuine | Guidance added: authorship is already verified, judge only how established the account is | Since Month 2 a post is accepted only if X names the contributor's connected account as its author, and one X account is linked to one wallet. In v1 the reviewer could not tell who wrote a post |
| 2. Content original | Guidance added: the same post cannot come in twice, look across different posts | Since Month 2 a post ID is stored once, under any handle or host, so exact resubmission is refused before review |
| 5. Single-account check | Guidance added: how to weigh the shared-funding note, and what its absence does not prove | Since Month 2 the review card shows how many submissions share a wallet funding source. v1 said nothing about it, and a count alone must not decide an outcome |
| 3, 4, 6 | None | Nothing in Month 2 changed what the reviewer sees for them |

<details>
<summary><strong>Full reviewer guide (v2): pass and fail examples for each signal</strong></summary>

### 1. Account genuine · fail code `R01_ACCOUNT`
*Question: is this a real, established account rather than a throwaway?*

*Rubric v2: The app has already checked that the connected X account wrote this post, and that no other wallet is connected to it now. Judge only whether the account itself is established.*

| Counts as pass | Counts as fail |
|---|---|
| Account has a history of its own posts from before the campaign. *E.g. two-year-old account posting regularly about dev tools.* | Created just before or during the campaign, no post history, default avatar or throwaway handle pattern. *E.g. account made yesterday, zero earlier posts, handle like `user84736291`.* |

### 2. Content original · fail code `R02_ORIGINAL`
*Question: did this person write this themselves?*

*Rubric v2: The same post cannot be submitted twice, under any handle or link. Look for near-duplicates across different posts.*

| Counts as pass | Counts as fail |
|---|---|
| Wording is the author's own, not shared with other submissions. *E.g. a post describing the setup in the author's own words.* | Near-duplicate of another submission, or visibly pasted template text. *E.g. same three sentences as another submission with one word swapped.* |

### 3. Task actually done · fail code `R03_TASK`
*Question: does the post show the person really used the product?*

| Counts as pass | Counts as fail |
|---|---|
| Contains specifics only someone who tried it would know. *E.g. "Funding took two wallet prompts; the release showed up in about 5 s."* | No specifics; could have been written without trying the product. *E.g. "Just tried it, amazing product, highly recommend!"* |

### 4. Follows the brief · fail code `R04_BRIEF`
*Question: does the post contain everything the campaign brief asked for?*

*Contributors are told: "This post can win a prize. Say so in the post: use X's Paid Partnership label or #ad." A label is no sign of spam. A missing label is a reason to answer no only when the brief asks for one.*

| Counts as pass | Counts as fail |
|---|---|
| Every required element of the brief is present. *E.g. brief asks for a screenshot and a link; both are there.* | A required element is missing: no product mention, wrong link or wrong format. *E.g. brief asks for a link to the docs; the post links somewhere else.* |

### 5. Single-account check · fail code `R05_MULTI`
*Question: is this one person submitting once, not one person behind several accounts?*

*Rubric v2: A shared-funding note means the wallets were first funded by the same account, or one funded the other: compare writing style and timing before failing on it. No note, or a funding source that was not checked, is not proof of independence; wallets activated from Friendbot never link.*

| Counts as pass | Counts as fail |
|---|---|
| Nothing links this account to another submission in the same campaign. *E.g. distinct voice, posted at an unrelated time, wallet funded independently.* | Writing style, timing pattern or wallet funding source links it to another submission. *E.g. two submissions minutes apart, same phrasing, wallets funded from the same source.* |

### 6. Not spam / farming · fail code `R06_SPAM`
*Question: is this a genuine contribution rather than reward farming?*

| Counts as pass | Counts as fail |
|---|---|
| Says something specific about the product. *E.g. names one thing that worked and one that did not.* | Generic praise with no detail, or phrasing that matches known farming patterns. *E.g. "Great project! To the moon! #airdrop"* |

</details>

---

## On-chain evidence

Mainnet hashes open on [stellar.expert](https://stellar.expert/explorer/public) (Stellar public network); testnet hashes on [stellar.expert testnet](https://stellar.expert/explorer/testnet). Each section names its network. Stellar resets its testnet from time to time; after a reset the testnet links no longer open.

### Month 3 · Stellar Builder Day İzmir, mainnet, 2026-11-26 – 2026-12-02

The first campaign on mainnet that contributors could enter: share your day at Stellar Builder Day İzmir on X. Run with Overblock and Stellar Türkiye; the budget was funded from Proofwork's own funder wallet, `GBZUBTIN7IQUDGWB5P45TANUIDVSAAEVJI5LH44N7772BMZK6Q6PNTFN`, which also funded the launch campaign below. Budget 50 USDC, reward 10 USDC, five places. One post was submitted, passed review and was paid; the rest came back to the funder when the campaign closed. Escrow [`CCY4B3Y7…WNZQT4I`](https://stellar.expert/explorer/public/contract/CCY4B3Y7G3ED3FZDVTNBEIKG74NI4STDCSVMFKKM3ZH3ARIIPWNZQT4I).

| Transaction | Hash |
|---|---|
| Escrow deployed | [1481eec1…](https://stellar.expert/explorer/public/tx/1481eec1ba876b83224ef4a043d2c6cf925be6091c777bb4b4d988a0cae750e9) |
| Budget funded (50 USDC) | [3aa75ef8…](https://stellar.expert/explorer/public/tx/3aa75ef895d978a94d4ad0b538cc4c338d586e35c83abf208d9b5d0eddfe6b27) |
| Decision recorded ([verify](https://proofwork.online/verify/dec_Xs8rHEvtfdicjA14CsA7lg)) | [867be230…](https://stellar.expert/explorer/public/tx/867be2309098367727b718453881f3f049385cc1afe0a90ad8aa251e17b43140) |
| Payout released (9.97 USDC to the contributor, 0.03 fee) | [289cb08d…](https://stellar.expert/explorer/public/tx/289cb08d65c31e501a01393d12f8c711a37d5bdc110031db3b511bc77812ba72) |
| Campaign closed by the funder | [f078bc9d…](https://stellar.expert/explorer/public/tx/f078bc9d93cd321e79ff22a00d876143e16db955505a04c1b6766818b79c5e17) |
| Remainder returned to the funder (39.88 USDC, 0.12 fee) | [6bb466f8…](https://stellar.expert/explorer/public/tx/6bb466f84dffeeeba0ddd4e26fb7138483982c75464e3a12509e6113122d091a) |

50 USDC in = 9.97 to the contributor + 39.88 back to the funder + 0.15 Trustless Work fee (0.3% of each transfer out, the remainder included). This confirms the 0.3% rate on mainnet.

### Month 3 · Mainnet launch campaign, 2026-11-25 – 2026-11-26

The launch check before any team funds: a small campaign funded by Proofwork's funder wallet, run end to end on mainnet. Budget 0.6 USDC, one post approved and paid, which emptied the escrow, so no remainder was left to return. Escrow [`CDCLMSWX…LXNMZYM`](https://stellar.expert/explorer/public/contract/CDCLMSWXIF54MZ5KKOLACVOHEPNEP5KNUCOP4MWA5MDQAEMRYLXNMZYM).

| Transaction | Hash |
|---|---|
| Escrow deployed | [279dcfed…](https://stellar.expert/explorer/public/tx/279dcfed24dd1ce4784811aa952f3efbd8b6eac296393de333dff6722aff5901) |
| Budget funded (0.6 USDC) | [da4b63c8…](https://stellar.expert/explorer/public/tx/da4b63c8a08cc1f8ab26ef365b8b605940979c6af78941fbd7af8b2af2b675c2) |
| Decision recorded | [4bc0ae98…](https://stellar.expert/explorer/public/tx/4bc0ae988ed53fdf62bf652d5a5c6328f4fdcba53bcc2b71aa6687cf3a3eb573) |
| Payout released (0.5982 USDC to the contributor, 0.0018 fee) | [1bd3d2c7…](https://stellar.expert/explorer/public/tx/1bd3d2c77da8136f89a462c4e9d0f1b34e31db4b872023cd430983e9e23b2964) |
| Campaign closed by the funder | [37e9a824…](https://stellar.expert/explorer/public/tx/37e9a8245f441c83d8ac3c7720352ed27a1702c62b34a1514226fe593eb18228) |

### Month 3 · Winners by place, testnet, 2026-12-08

Built from the Builder Day feedback: let the funder set the prizes and pick the winners after the deadline. A winner campaign run once through the app's own services against Trustless Work's testnet API: prizes 3 / 2 / 1 USDC, budget 7 USDC, five eligible passes. A place given before the deadline was refused ("winners are picked after the deadline"). After the deadline the funder gave places 1–3 to three of the five; one `update-escrow` appended three milestones of different amounts, each described `<shortId> #<place> <url>`, and the descriptions read back unchanged from chain. Submissions and PASS decisions were written to the run's database directly: the X check and the review screen are unchanged by this feature and covered by the Month 2 run. Escrow [`CDGN2QFL…NIS5PJXYZ`](https://stellar.expert/explorer/testnet/contract/CDGN2QFL4VELMOD2JGJB7HWMYQ5VV4G7XVJG7OZULFJGW3LNIS5PJXYZ).

| Transaction | Hash |
|---|---|
| Escrow deployed | [09ca5df3…](https://stellar.expert/explorer/testnet/tx/09ca5df3b1e4993ed1020613f3fa42e35cc7daf0236d427dc20b192abe48416c) |
| Budget funded (7 USDC) | [272a3b45…](https://stellar.expert/explorer/testnet/tx/272a3b45893a037143840ed727447c008f7ff7a5e7ff5da093714e837a9ea829) |
| Three prize milestones appended (3, 2, 1 USDC) | [180595bd…](https://stellar.expert/explorer/testnet/tx/180595bd4deed491e44867f06ece08d48a6170c56c9f19e48efe5d95c51416a9) |
| 2nd place released | [9e23b8ed…](https://stellar.expert/explorer/testnet/tx/9e23b8ed049b156927c407dfe30e2f007a9e61c3c8bb0d89a64d434df1afa829) |
| 1st place released | [191d3ecd…](https://stellar.expert/explorer/testnet/tx/191d3ecd2f7bb0ed9ae80ff469b380338aecb4961393deaa4c72d33908e41ecf) |
| 3rd place released | [59c1c2fb…](https://stellar.expert/explorer/testnet/tx/59c1c2fb9e71dcebe96892841c7d98306648ec36043331173c78f0d9c47778ea) |
| Campaign closed | [7eff1f7e…](https://stellar.expert/explorer/testnet/tx/7eff1f7e731c7f6325673d84a4fe2d71d8651d0a6b43d57e5667ee6fc1cf0f2d) |
| Remainder returned to the funder | [6d971286…](https://stellar.expert/explorer/testnet/tx/6d971286744387062760628a3b9c35fffb268051727d5ceb5614ff9bb5724515) |

The winners received 2.991, 1.994 and 0.997 USDC (each prize less the 0.3% Trustless Work fee); the two passes left without a place received nothing, and the unassigned 1 USDC went back to the funder with the remainder.

The Month 1 and Month 2 runs below are on Stellar testnet; proofwork.online served testnet until 2026-11-25.

### Month 2 · Live run on proofwork.online, 2026-10-29

The whole Month 2 path, run once in the app's own pages with three Freighter wallets: a team wallet and a contributor wallet created for the run, and the operator. The team and the contributor used nothing but the app. The operator's wallet got its reviewer role from `pnpm role:grant` at 11:11, between the request and its approval; the access log on the second screenshot shows it. The Month 2 demo video was recorded from this run.

| Time (UTC) | Who | Step | Result |
|---|---|---|---|
| 11:08 | Team | Requests funder access | Pending ([screenshot](docs/screenshots/live-01-request-pending.jpg)) |
| 11:13 | Operator | Approves on `/admin` | Grant shown in the access log ([screenshot](docs/screenshots/live-02-admin-approved.jpg)) |
| 11:15 | Team | Creates a campaign: 1 USDC reward, 3 USDC budget | Limits: 0 of 2 campaigns, 0 of 100 USDC ([screenshot](docs/screenshots/live-03-limits.jpg)) |
| 11:15–11:16 | Team | Readiness check, adds the USDC trustline in the app, checks again | Not ready → ready ([before](docs/screenshots/live-04-not-ready.jpg), [after](docs/screenshots/live-05-ready.jpg)) |
| 11:16–11:20 | Team | Deploys and funds the escrow | Balance 3 USDC, read from Stellar ([screenshot](docs/screenshots/live-06-funded.jpg)) |
| before 11:25 | Contributor | Connects X (`users.read tweet.read`) | "X account connected" ([screenshot](docs/screenshots/live-07-sign-in-with-x.jpg)) |
| 11:25 | Contributor | Submits a post written by another account | Refused, nothing stored ([screenshot](docs/screenshots/live-08-other-account-refused.jpg)) |
| 11:25 | Contributor | Submits a post written by the connected account | In review ([screenshot](docs/screenshots/live-09-own-post-accepted.jpg)) |
| 11:25–11:28 | Operator | Reviews: six signals pass, PASS recorded on-chain | Decision [`dec_rkKU9cVIsC-L1GJKPdmVDw`](https://testnet.proofwork.online/verify/dec_rkKU9cVIsC-L1GJKPdmVDw) ([screenshot](docs/screenshots/live-10-review.jpg)) |
| 11:28–11:29 | Team | Approves and releases the payout | Paid, 1 of 1 released ([screenshot](docs/screenshots/live-11-paid.jpg), [on-chain activity](docs/screenshots/live-12-on-chain-activity.jpg)) |

| Transaction | Hash |
|---|---|
| Escrow deployed | [53fe7061…](https://stellar.expert/explorer/testnet/tx/53fe70612b9de4a4d24f611843aaa6ecc4dae39f49d910646c47705360ab0c92) |
| Budget funded | [ec3205b8…](https://stellar.expert/explorer/testnet/tx/ec3205b82b0c6c588d00ca6bad46b7fef92aaf98cf09150a075eae68b9a69327) |
| Review decision written | [e2002f4f…](https://stellar.expert/explorer/testnet/tx/e2002f4f0fc9d098023095075a7eeb4d61a3a14548efa9d40b425dd25231281c) |
| Payout milestone added | [8985571d…](https://stellar.expert/explorer/testnet/tx/8985571d631d9941e7587a6410ebdeb6bbe9a7b47d78217ce34cae714d28eab1) |
| Payout marked delivered | [ac32b4b0…](https://stellar.expert/explorer/testnet/tx/ac32b4b0342175f103ac7d4927ccf7fbdef90697cb7e294b300d4b2e5fc26360) |
| Payout approved | [55ef924d…](https://stellar.expert/explorer/testnet/tx/55ef924ddb36faf1950a6bbdda756931cbd97760b465de04c290b13623e78573) |
| Payout released | [4367ab0a…](https://stellar.expert/explorer/testnet/tx/4367ab0aa588449ac6da294d6a60e8375e8f2417ee0240d56c0cbc16af67c852) |

The contributor received 0.997 USDC: the 1 USDC reward less the 0.3% Trustless Work fee. The team wallet was [`GCGPQPQ4…V544WAP2`](https://stellar.expert/explorer/testnet/account/GCGPQPQ4FHXLO2R6H3HIVSCVYFGQAULTDC7OO5NTLAVCW4GBV544WAP2). This run did not show a multi-account warning, because both new wallets were created by Friendbot, which the check leaves out.

### Month 2 · Team path rehearsal, 2026-10-13

The path a team takes, run on testnet with a funder wallet that never had a role: access request, approval, readiness, deploy, fund, the per-funder caps (third deploy refused at 2 of 2), abandoning an unfunded campaign, revocation after funding, close, and the remainder return.

| Step | Hash |
|---|---|
| Deploy (after the wallet went from not ready to ready) | [5e5759254e86…](https://stellar.expert/explorer/testnet/tx/5e5759254e86e8dc08f1f5e3bfa7d3daa80fea4364e67578935ee0eae143f535) |
| Fund | [aa5f5a7fabdc…](https://stellar.expert/explorer/testnet/tx/aa5f5a7fabdca1670c090aeb57dac7c1fbe825ebde71be2cb8a609a543518ce0) |
| Close: dispute the close milestone | [543b1fd6c5e7…](https://stellar.expert/explorer/testnet/tx/543b1fd6c5e7ee68170eea975c0c1acbbc6c404ac70bae07a8d2bf05af84bf67) |
| Remainder returned, 4.985 of 5 USDC after the 0.3% fee | [2df7fde33230…](https://stellar.expert/explorer/testnet/tx/2df7fde332303415e48ed3c53163a1c3e1b8e512a5a2c68facdd8a8e0286bbb1) |
| Remainder returned in the app, signed by the resolver's own wallet with no server key | [3b7a2b91a5f4…](https://stellar.expert/explorer/testnet/tx/3b7a2b91a5f4e4d0638f38b5ddd6c455f2456201a6dc15690c7c90ce7d9bc1dd) |

### Month 2 · Shared funding source, 2026-10-12

Four new wallets: P and D were activated by Friendbot, then P created B and C. The app read each wallet's creator back from Horizon with the same call that runs on every submission. B and C (same creator) and P and B (one created the other) each showed "1 other submission". P and D, both from Friendbot, showed none. Creation transactions: [P](https://stellar.expert/explorer/testnet/tx/64a28cb008a1d4c29d5fa394b91730437781381294e2fb0e629af9367bf4c095) · [D](https://stellar.expert/explorer/testnet/tx/36fbaa68c955861280238b3b551eabba5f8d51d4bf2476feffe156e77acf2421) · [B](https://stellar.expert/explorer/testnet/tx/0141a497d7d3d0c855cdd5bb2ee16f8842dbf9379676a734d6834355723b9733) · [C](https://stellar.expert/explorer/testnet/tx/7e8b9d1c4a6604203425c57a5e53cac09cc12ebbc68092f04b65bcd4a6fc5596).

### Month 1 · Escrow cycle, 2026-09-23

Run: 2026-09-23T13:37:47Z · Trustless Work v1 multi-release · Contract `CCDKBF7H5NOMNHBLYP7DFMAPBUA4YJ2DMOLETHIDNKKMLAX2PZC33WBF`

| Step | Tx hash | Note |
|---|---|---|
| 1 deploy | [31c9dd13adca…](https://stellar.expert/explorer/testnet/tx/31c9dd13adcad008bd8b82f1a16c3b3265005faf5024c730f7b065e5de5dcff4) | |
| 2 fund | [9fe69bb62061…](https://stellar.expert/explorer/testnet/tx/9fe69bb62061c736e1ed6f885803a4488c78947ba5b59348ed8966da863894ba) | 5 USDC |
| 3 append milestone after funding | [a0a57d936860…](https://stellar.expert/explorer/testnet/tx/a0a57d9368609f09b717235ea74b765ed68170f7a3df3a63f52b84f31608c8de) | |
| 4a mark delivered | [cc32e7c67cee…](https://stellar.expert/explorer/testnet/tx/cc32e7c67cee231c0608f834515d789bdc2cfe88165dcf8c121fb4facf147fd1) | |
| 4b approve | [f746db8422f6…](https://stellar.expert/explorer/testnet/tx/f746db8422f6bae8505cc54aa02c8b45a3347a94f82d60eb8d5b87ef9abc8919) | |
| 4c release | [360d69ee23f8…](https://stellar.expert/explorer/testnet/tx/360d69ee23f843dbb237bd1d7533f14b891ac47bb83fdd9d25bb62eecf20658e) | 1 USDC → contributor |
| 5a dispute close milestone | [ae5fccb27c62…](https://stellar.expert/explorer/testnet/tx/ae5fccb27c622d4797724e4928252be5b14d0f8e58a4350f5843285226121e77) | |
| 5b withdraw remaining → funder | [650cb074d28e…](https://stellar.expert/explorer/testnet/tx/650cb074d28ee51bd5b58b37fcccf8ccb361449f6937c97bde6dd966c58935dd) | 3.988 of 4 USDC after the fee |
| 6 decision ledger | [1be85aa3bc19…](https://stellar.expert/explorer/testnet/tx/1be85aa3bc199d8643aefe9c17b1f0ed97d8e7c05b863bb94ed541ac3a72d19e) | key=pw:spike001 hash=6a72919fdfbd4426… |

Canonical decision record of step 6. Its SHA-256 is the memo hash of that transaction:

```json
{"v":1,"submission":"spike001","campaign":"spike","reviewer":"GCWGOELY7A55VZHJFRZBKR7ZMKURNYPUF2K3KL37ESBB2P7MJTZNCCC3","outcome":"PASS","reason":"R00_PASS","signals":{"account_genuine":true,"content_original":true,"task_done":true,"follows_brief":true,"single_account":true,"not_spam":true},"appealOf":null,"decidedAt":"2026-09-23T13:37:43.897Z"}
```

**Contributor onboarding, 2026-09-26.** A new wallet went from "does not exist" to "can receive USDC", using the same browser code as the contributor page: Friendbot [8212c2e7d159…](https://stellar.expert/explorer/testnet/tx/8212c2e7d159796fd8b4330971d6f1e4fc36d2b284891b777d0f1495cf432e24), then the USDC trustline [4c6ea31c82be…](https://stellar.expert/explorer/testnet/tx/4c6ea31c82be7c2e6a2abae5de1d22a25204c8a9aa4228c8713770961603db44).

---

## Verify a decision yourself

You need no code, account or wallet.

1. Open [testnet.proofwork.online/verify/dec_rkKU9cVIsC-L1GJKPdmVDw](https://testnet.proofwork.online/verify/dec_rkKU9cVIsC-L1GJKPdmVDw), the decision from the Month 2 live run on testnet. The page shows the canonical record. Your browser hashes it, then asks Horizon, Stellar's public server, for the transaction and compares its result, memo, entry, sender and network. It says "On chain" only when all of them agree. The next steps do the same by hand; note the 64-character hash.
2. Click **Open transaction**. stellar.expert opens [e2002f4f…](https://stellar.expert/explorer/testnet/tx/e2002f4f0fc9d098023095075a7eeb4d61a3a14548efa9d40b425dd25231281c).
3. Check that the transaction succeeded and that its **memo** (type hash) equals the hash from step 1.
4. Check the **manage data** operation: the name is `pw:` and the submission's short ID, the value is `v1|PASS|R00_PASS|<first 16 characters of that hash>`. In decisions since 2026-12-11 a second operation removes the entry again in the same transaction. That is expected.
5. Check the **source account**: it must be Proofwork's decision ledger account, on testnet `GC4AVTIGOKNIMZ4B2MDNM4F53WGHBIIA3POQMGXCXEUDQSIEFY3N4B6C` and on mainnet `GB3EVUWGXUUNLAMBSAKQVDCCCG6ASJYZNADQ7LBIDRFK4LMQRUI4QEFF`. The address is also printed in full on every `/verify` page of that network. A transaction sent by any other account is not a Proofwork decision, even when the hash matches.

If all of it matches, the record you read was written by Proofwork's ledger account at the time of that ledger, and it has not changed since.

**What this does not prove.** The reviewer's note and the link of the post are kept by Proofwork and are not part of the hashed record. The record names the reviewer, but the reviewer's wallet does not sign it: the server's ledger key does. And a match says what was decided, not that the decision was right.

A mainnet decision checks the same way: [proofwork.online/verify/dec_Xs8rHEvtfdicjA14CsA7lg](https://proofwork.online/verify/dec_Xs8rHEvtfdicjA14CsA7lg) is the Builder Day decision, written in tx [867be230…](https://stellar.expert/explorer/public/tx/867be2309098367727b718453881f3f049385cc1afe0a90ad8aa251e17b43140). Its manage data value starts with `v2`.

**Worked example (Week 1 spike).** Tx [1be85aa3…](https://stellar.expert/explorer/testnet/tx/1be85aa3bc199d8643aefe9c17b1f0ed97d8e7c05b863bb94ed541ac3a72d19e) carries memo hash `6a72919fdfbd4426a88b50a293779bede72201987328912e593acbffd721220f`. Explorers that show it in base64 display `anKRn9+9RCaoi1Cik3eb7eciAZhzKJEuWTrL/9chIg8=`, which is the same bytes. Its manage data is `pw:spike001` = `v1|PASS|R00_PASS|6a72919fdfbd4426`. That hash is the SHA-256 of the canonical JSON above.

---

## Customer development

Conversations in Month 2 (October–November 2026). Teams are named; people are given by role only.

| Team | What was discussed | Next step |
|---|---|---|
| SubRosa | At which stage SubRosa can be integrated with Proofwork | Pilot partnership planned for Month 3 |
| SendAll | Paying every approved contributor of a campaign in one transaction through SendAll's multi-recipient payments | Possible partnership for batch payouts |
| SprintOS | Running a campaign on Proofwork | Agreed to be named as a pilot partner |
| Beaver402 | Running a campaign on Proofwork | Agreed to be named as a pilot partner |
| Stellar Türkiye chapter | Where Proofwork stands, and when to apply to the Stellar Community Fund | Apply after the third Instawards month, with integrations and users in place |

Month 3 (November–December 2026):

| Team | What happened | Next step |
|---|---|---|
| Overblock | Stellar Builder Day İzmir content campaign on mainnet, run with Overblock and Stellar Türkiye; the budget was funded from Proofwork's wallet | Feedback: let the funder set the prizes and pick the winners after the deadline. Built in Month 3 (winners by place) |
| LCRD (on-chain credit, Stellar testnet) | Proofwork's escrow-settled payouts as a verified income source for LCRD's credit score | Integration partner: Proofwork is listed among LCRD's verified income sources, next to GrantFox and Drips Wave ([announcement](https://x.com/proofworkapp/status/2130304274852626876)) |

Website traffic, last 30 days to 2026-10-29 (Vercel Web Analytics): 77 visitors, 197 page views ([chart](docs/screenshots/traffic-30-days.jpg), [pages and referrers](docs/screenshots/traffic-pages-referrers.jpg)).

---

## Security

- **Who can move a budget.** Nothing on Proofwork's server can release or withdraw one. A release needs the funder's wallet, and the return of the remainder needs the resolver key, kept in a wallet outside the server. What the two together could do is under [Who can move the money](#who-can-move-the-money).
- **Wallet login.** A single-use signed nonce with an expiry. A wallet that signs no messages signs a transaction that carries the nonce instead; its sequence number is 0, so the network can never accept it. The session cookie is httpOnly, Secure and SameSite=Lax, and logout revokes the session on the server.
- **Authorization** is checked in the service layer on every mutation, against the caller's wallet, role and campaign ownership. Roles change through one function only, which writes the access log in the same database transaction.
- **Input.** Every route and server action validates with zod. Submission links must be `https://x.com/<handle>/status/<id>` (or twitter.com), and the server never fetches them: it asks X's API on a fixed host about the numeric post ID only.
- **X data.** From Sign in with X the account ID and when it was connected and disconnected are kept. Tokens, codes, the PKCE verifier and post text are never stored or logged. The link of a submitted post contains the handle, and that link is stored.
- **Secrets** live only in the server environment. They are validated on first use, never logged and never in the client bundle.
- **Security headers** (CSP, HSTS, nosniff, Referrer-Policy, frame-ancestors none) are set on every response, and every public write endpoint is rate limited.
- **Blind review.** The queue shows no contributor identity beyond the post link. Its notes are dates, counts and yes/no flags, never an address: other submissions with the same funding source, other wallets this X account was connected to, earlier paid posts that are gone from X, a post older than its campaign, and a wallet the campaign's funder created. No note changes an answer.
- **Order of the queue.** Campaigns past their deadline come first, then re-reviews. The rest is in an order that differs per reviewer and says nothing about when a post came in.

---

## Known limits

- **Mainnet is new.** Two campaigns have run on mainnet so far, both funded by Proofwork. Mainnet runs as its own deployment with its own keys and database ([Mainnet](#mainnet)); testnet stays at testnet.proofwork.online, where USDC has no value.
- **One release transaction per payout.** Trustless Work v1 builds one transaction per milestone, so N payouts need N funder signatures. v2 batch approve-and-release is on the roadmap.
- **The close is manual.** The remainder returns only after the funder closes and the resolver signs. There is no timer. The 0.3% protocol fee also applies to the remainder.
- **No fixed date for the winners.** Nothing makes a funder pick them by a certain day. The campaign page says so, and shows how many posts passed and how many prizes were given.
- **A prize the winner cannot receive holds up the close.** When a winner removes the USDC trustline after the prize was approved, or disputes it on the contract, the campaign cannot close. The winner makes the wallet ready again, or the prize is settled on the contract: `pnpm escrow:direct <contract>` writes the dispute and the settlement for the right wallets to sign, and `pnpm escrow:close <contract> --record <tx>` records the settlement ([operator scripts](#getting-started)).
- **Less than one cent can stay in the escrow.** When prizes do not divide the budget evenly, a leftover under 0.01 USDC counts as nothing left and is not returned.
- **No notifications.** A contributor sees a decision, a prize or a payment on the campaign page and under My submissions.
- **A blocked funder's campaigns stop.** They take no posts and give no new prizes. The budget stays in the escrow, and the funder can still release approved prizes and close.
- **Very small review sample.** One reviewer, and one decision in each of the two mainnet campaigns. The review results are a first signal, not a fraud benchmark.
- **The funding warning is a hint.** It sees only the account that created a wallet. When that account is the campaign's own funder, the reviewer sees a note, and the operator sees the wallet on `/admin` once it has a prize; one wallet in between hides both. Wallets activated directly from Friendbot never link.
- **The author check says who posted, not what or when.** Whether a post is original work stays a rubric signal for the reviewer. A post older than the campaign is accepted; the reviewer and the funder judge its date. Every submission, every PASS and every new prize depends on X being reachable.
- **Proofwork's keys can move a budget.** Before the close it takes two of them: a server key opens a dispute, and the resolver key then names any address. After the funder's close, and for a prize in dispute, the resolver key needs no second key. The contract does not limit it to the funder. Proofwork keeps the keys apart, the resolver key in a wallet ([Who can move the money](#who-can-move-the-money)).
- **Every escrow step needs Trustless Work.** While Trustless Work's service is down, no escrow step can be started: nothing is deployed, funded, released or closed here. The budget stays in the contract. The same keys can call the contract directly on Stellar: `pnpm escrow:direct` writes the transaction for the right wallet to sign, and `pnpm escrow:close <contract> --record <tx>` records a payout, a settlement or a return here ([operator scripts](#getting-started)). A close is recorded when the funder presses Close in the app.
- **The audit covers an earlier version.** Runtime Verification audited an earlier version of Trustless Work's contracts in August and September 2025; the version these escrows run is newer. Proofwork has deployed no contract of its own.
- **One key must be enough.** Deploy, fund, each release and the close are each one transaction signed by the wallet that signed in. An account that needs a second signature cannot run a campaign, and adding a required signer while one is open stops its payouts until that is undone.
- **Two wallets work on mainnet only.** LOBSTR's extension and HOT Wallet sign for mainnet whatever network a page asks for, so the testnet site leaves them out.
- **Sign-in checks the key, not the account's signers.** If the key behind an address leaks, changing the signers on Stellar does not end its access here: ask the operator to block the wallet. An operator's wallet cannot be blocked: it loses the role first (`pnpm role:grant G... ops --revoke`).
- **The hashed record does not name the post.** It holds the submission's short ID. The link and the reviewer's note come from Proofwork's database. For a winner, the escrow contract holds the link as well, with the post's ID and without the X handle; older payout lines may carry the link as it was submitted, with the handle.
- **Signing late can fail.** A prepared transaction has a time bound. In the live run, a fund signed about three minutes after it was prepared was rejected, and pressing Fund again worked.

---

## Roadmap

- A mainnet campaign funded by another team through the funder flow, and the debrief interview afterwards.
- Rubric v3 from real campaign data: catch rate and false-positive rate per signal, once campaigns with planted submissions have run.
- Trustless Work v2 batch approve-and-release, so one signature pays every winner.
- A Soroban contract for decision records that can be queried by submission ID.
- An in-app second-reviewer mode, to measure reviewer agreement on every campaign.

---

## Getting started

Requirements: Node.js 26, which CI and both sites run (22.12 or later works too), pnpm, Postgres, and a Trustless Work testnet API key. These steps set up a testnet build; [Mainnet](#mainnet) lists what a mainnet deployment needs.

```bash
pnpm install
cp .env.example .env          # fill in; every variable is described in the file
pnpm keys:gen                 # testnet server keys → paste into .env (--mainnet: server keys only)
pnpm accounts:prepare         # create the accounts on testnet, open USDC trustlines
pnpm db:migrate
pnpm dev
```

Grant the first operator role with the script. After that the operator adds and removes reviewers on `/admin`, teams ask for funder access at `/campaigns`, and the operator decides at `/admin`. The `ops` role changes with the script only.

```bash
pnpm role:grant G...OPERATOR ops
pnpm role:grant G...OPERATOR ops --revoke      # removes the one role named
```

Quality gate:

```bash
pnpm check                    # typecheck + lint + unit tests
RACE_DATABASE_URL=postgres://postgres@localhost:5432/postgres pnpm test two-servers
```

The second line plays two servers of the app against each other on a real Postgres, whose user must be allowed to create databases. Without the variable those tests are skipped.

`pnpm install` switches on the pre-commit hook. It refuses secrets, environment files and any Markdown but README.md, and runs typecheck and lint when a TypeScript file is staged; it does not run the tests. CI applies the same rules to every file and also runs the tests, the audit and the build.

**Operator scripts**

They read `.env`, which the template sets to testnet. A value in front of the command, or exported in the shell, wins over the file. For something on the live site put `NEXT_PUBLIC_STELLAR_NETWORK=mainnet` in front, and the live `DATABASE_URL` too when the script reads or writes the app's records (`escrow:close`, `role:grant`, `evidence:dump`). `pnpm preflight` and `pnpm x:check` read the app's whole environment: for the live site run them with that deployment's values, `STELLAR_NETWORK=mainnet` included. Leave `HORIZON_URL`, `SOROBAN_RPC_URL`, `USDC_ISSUER` and `TW_BASE_URL` empty in `.env`, as the template does: they then follow the network.

| Command | What it does |
|---|---|
| `pnpm spike` | Runs the full escrow cycle on testnet (deploy, fund, append, deliver, approve, release, dispute, remainder) and one decision record |
| `pnpm escrow:close <contract>` | Returns a closed campaign's remainder with the resolver key and records it on the campaign. `--no-record` returns it without opening the database. `--record <tx>` records what a transaction made outside the app did to the escrow: a return, a payout or a settled dispute, read from the transaction itself |
| `pnpm escrow:direct <contract> [step]` | To settle a prize in dispute, which no page of the app does, and to pay, close or return while Trustless Work's service is down. Shows the escrow as the ledger holds it, or writes one step as an unsigned transaction for the wallet the escrow names: `release <n>`, `dispute <n>` (0 is the campaign's close), `resolve <n> <G...>=<amount>` or `withdraw`. That wallet signs and sends it within ten minutes, for example in Stellar Lab. Needs no key and sends nothing |
| `pnpm evidence:dump <slug> [name]` | Writes every on-chain transaction and decision of a campaign, with explorer links, to a local report |
| `pnpm preflight` | Checks a deployment before it takes a campaign: the server accounts exist and hold XLM, the resolver exists and is not a server key, each can sign alone, Trustless Work accepts the API key, the Soroban RPC answers for the right network, X and rate limiting are configured, the database has every migration. It warns about each open campaign whose escrow names other keys and, on mainnet, when the database already holds campaigns, `PUBLIC_FUNDING_SOURCES` is empty or the RPC is the public default. Reads only |
| `pnpm x:check <post id> <account id>` | Sends one post-author lookup to X for a known post, before a campaign takes submissions |
| `pnpm notices` | Writes `public/third-party-notices.txt` again. Run it after a dependency change and commit the result |

---

## Deployment

| What | Where |
|---|---|
| App | Vercel, one project per network. `main` deploys both to production, and every other branch gets a protected preview |
| Domain | Mainnet: [proofwork.online](https://proofwork.online) (`www` redirects to the apex). Testnet: [testnet.proofwork.online](https://testnet.proofwork.online), which asks search engines not to list it |
| Database | Mainnet: Supabase Postgres. Testnet: Neon Postgres. The two share nothing |
| Rate limiting | Upstash Redis. Mainnet and testnet share one Upstash database and its quota; a prefix (`pw:mainnet`, `pw:testnet`) keeps their keys apart |
| Chain | Mainnet: `horizon.stellar.org`, Soroban RPC, Trustless Work `api.trustlesswork.com`. Testnet: testnet Horizon and Soroban RPC, Trustless Work `dev.api.trustlesswork.com` |
| X | `x.com` (authorize redirect) and `api.x.com` (token, account and post lookup), fixed in code |
| CI | On every pull request and every push to `main`: `pnpm audit`; repo hygiene, typecheck, lint and `next build` (`check`); the unit tests in three parts (`test`); two servers at once on a real Postgres (`race`). The audit also runs once a day |

- **Merging.** Merge to `main` only when the `check` job is green and so are `race` and all three `test` jobs: Vercel deploys a push to both networks before CI has finished, so nothing else holds a broken commit back. A change to `src/escrow` or to the payout services also gets one short money flow (deploy, fund, approve, release, close) on the branch's protected testnet preview first.
- **Installs.** Vercel starts from the previous build's `node_modules`. An install on top of it leaves out a changed patch from `patches/` and says nothing, so `vercel.json` installs from scratch, and a build stops when an installed package lacks its patch.
- **Environment.** Values are set only in the Vercel dashboard, per scope. Two have the `NEXT_PUBLIC_` prefix and reach the browser: `NEXT_PUBLIC_STELLAR_NETWORK`, the network name, which it needs to sign for the right network, and `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID`, the Reown project ID for phone wallets. `src/config/env.ts` validates them on first use. Preview and production use separate keys, session secrets and databases. `FUNDER_SECRET` and `DISPUTE_RESOLVER_SECRET` are never set on Vercel: they stay on the machine of whoever holds them.
- **X credentials** (`X_CLIENT_ID`, `X_CLIENT_SECRET`, `X_REDIRECT_URI`, `X_BEARER_TOKEN`) are set all together or not at all. Without them the app runs but takes no submissions.
- **Funder caps.** `FUNDER_MAX_OPEN_CAMPAIGNS` (default 2) and `FUNDER_MAX_OPEN_BUDGET` (default 100 USDC).
- **Site origins.** Sign-in and every write (POST, PUT, PATCH, DELETE with a JSON body) are accepted only from the network's own site, `https://proofwork.online` or `https://testnet.proofwork.online`, on a Vercel preview from its own deployment and branch URLs, and outside production from `http://localhost`, `127.0.0.1` or `[::1]` on any port; anything else gets 403 "cross-site request refused". Any other address must be listed in `APP_HOSTS` (comma-separated origins, e.g. `https://staging.example.com`).
- **Migrations** are run by hand, never in the build: preview branch first, then production, before the deploy that needs them. A production build stops when its database is behind the code; when the database does not answer, the build warns and goes on. They are written to stay backward compatible, so a Vercel Instant Rollback is safe for the schema. It is not safe across a changed key or password: the old deployment comes back with its old values ([When something breaks](#when-something-breaks)). Neon point-in-time restore is the recovery path for the testnet database. For the mainnet database no restore has been rehearsed yet.
- **Database roles.** Migrations run as the role that owns the tables (`MIGRATION_DATABASE_URL`, falling back to `DATABASE_URL`); `drizzle-kit` prints the host and database it is about to change. The running app is meant to connect as `proofwork_app`, which migration 0024 creates without a login: it reads and writes rows, cannot change the schema, truncate or create roles, and cannot update or delete a row of `decision`, `access_log` or `review_time`. To switch a deployment, give the role a password as the owner (`ALTER ROLE proofwork_app LOGIN PASSWORD '...'`, never in a file), set the deployment's `DATABASE_URL` to that role, redeploy, and check `/api/health`. A table added later needs its own `GRANT` and `proofwork_app_rows` policy in its migration; `tests/unit/rls.test.ts` fails when it has none, and every unit test runs as this role. Row level security is on for every table, and Supabase's `anon`, `authenticated` and `service_role` hold no grant.
- **On-chain state is never rolled back.** An escrow operation that was in flight is reconciled against the chain the next time it is prepared or submitted.

### Mainnet

One setting picks the network: `STELLAR_NETWORK` on the server and `NEXT_PUBLIC_STELLAR_NETWORK` in the build, which must agree: until they do, every page that needs the server settings answers with an error. From it follow the network passphrase, Horizon, the USDC issuer (Circle's `GA5Z…KZVN` on mainnet), the Trustless Work host, the explorer links, the CSP and the wording on every page. A mainnet deployment refuses a testnet Horizon or Trustless Work host and any USDC issuer but Circle's.

What a mainnet deployment needs, none of it shared with testnet:

| What | How |
|---|---|
| Database | A new, empty Postgres database (the live one is on Supabase). Testnet campaigns and their contract IDs mean nothing on mainnet |
| Trustless Work key | A mainnet API key, requested from their dApp. A testnet key is refused by `api.trustlesswork.com` |
| Server keys | `pnpm keys:gen --mainnet` prints the platform admin, platform ops and decision ledger keys and a session secret. The admin account needs a USDC trustline. For network fees `pnpm preflight` asks for 5 XLM free on it and 2 XLM on each of the other two. The health check warns earlier: it reports an account under 10 XLM as down, unless `HEALTH_MIN_XLM_ADMIN`, `HEALTH_MIN_XLM_OPS` and `HEALTH_MIN_XLM_LEDGER` are set lower. None of the three ever holds USDC |
| Dispute resolver | Created in a wallet, never in an env file. Only its public key is configured (`DEFAULT_DISPUTE_RESOLVER_PUBKEY`); it signs the remainder return in the app |
| Soroban RPC | `SOROBAN_RPC_URL`, from a provider account of its own. Without it the app uses a public server that promises nothing, and every money step reads the escrow there |
| Funder caps | `FUNDER_MAX_OPEN_CAMPAIGNS` and `FUNDER_MAX_OPEN_BUDGET`, set for real money. `/custody` shows the values in force |
| Public funding sources | `PUBLIC_FUNDING_SOURCES`: exchange withdrawal wallets, so contributors who withdrew from the same exchange are not flagged as linked |
| X callback | The mainnet host's `/api/x/callback`, registered on the X app |

`pnpm preflight`, run with the deployment's environment, checks what the server can see of this without signing or writing anything: an empty database (a WARN when it already holds campaigns), the Trustless Work key on the mainnet host, the Soroban RPC, the server accounts and the resolver on chain with their XLM and signing weight, the funder caps in force, and a WARN when `PUBLIC_FUNDING_SOURCES` is empty. It cannot see the X app, so check there that the callback is registered.

On mainnet there is no Friendbot and no faucet. A new wallet is shown how much XLM to send to itself, and the USDC trustline is still added in the app. `/custody` tells a team where its budget sits, which key can move it, and what it costs.

---

## When something breaks

The uptime workflow asks both sites for `/api/health` every 30 minutes and fails when one is not healthy, so GitHub writes to the repository owner. The full report (`curl -H "Authorization: Bearer $CRON_SECRET" https://<host>/api/health`) names the part that is down, and each has a row below: `database`, `schema` (its migrations), `redis` (Upstash), `horizon`, `soroban-rpc`, `trustless-work`, `balance:<account>` (a server account's XLM), `post-sweep`, `escrow-guard` (for a day after Trustless Work sent a transaction that Proofwork refused to sign) and `x` (when X refuses our credentials). GitHub starts scheduled runs late or not at all when it is busy, so a gap of hours is possible. No case below moves a budget by itself.

| What happened | What it means | What to do |
|---|---|---|
| Bad deploy | The site is wrong or down | Vercel Instant Rollback to the last good deployment. If a key or password changed since then, do not roll back: fix and redeploy. After a rollback Vercel stops promoting new pushes, so promote the repaired deployment by hand. Until then two things wait: do not approve a prize again that was settled without its winner (the old version offers it, and it then blocks the close), and a campaign that was never funded and closed with money in its escrow is missing from the resolver's list. A deploy that got no answer counts against its funder's limits there, so its button can be off. This turns it on again: `update escrow_op set status = 'failed' where kind = 'deploy' and status = 'submitted' and error is not null;` |
| Leaked key or password | See the table below | Change it in the order given there, then redeploy. Do not roll back to a deployment that holds the old value |
| Database down | Pages with data fail, nobody can sign in or act | Look at the provider's status page. After a restore from a backup, compare every open campaign with its escrow on stellar.expert before anyone signs: a payout made after the backup is on Stellar but not in the app |
| Database behind the code | The code expects a migration that this database has not had, so what reads the changed tables fails | Run `pnpm db:migrate` with the URL of that database's owner as `MIGRATION_DATABASE_URL` in front. It prints the host and the database before it changes anything. Nothing needs a redeploy |
| Trustless Work down | No escrow step can be started. Reading, submitting and reviewing go on | Wait and tell funders with an open deadline. A step that was sent is picked up when the funder tries again. If it cannot wait, `pnpm escrow:direct <contract>` writes a release, close, settlement or return for the right wallet to sign without Trustless Work, and prints how to record it afterwards. For the live site put `NEXT_PUBLIC_STELLAR_NETWORK=mainnet` in front of both commands, and the live `DATABASE_URL` in front of the one that records |
| Transaction refused | Trustless Work sent a transaction that was not the step asked for. Proofwork refused it, so nobody signed it | The report names the step and the check that failed. Ask Trustless Work what changed, and do not loosen the check to get a step through. If they moved to other escrow code, that code goes into `src/escrow/codes.ts` first, then `TW_DEPLOYER_CONTRACT_ID` and `TW_ESCROW_WASM_HASH` are set together. A release, close, settlement or return that cannot wait: `pnpm escrow:direct <contract>`, as in the row above |
| Soroban RPC down | Escrow balances and states cannot be read, so escrow steps are refused | Set `SOROBAN_RPC_URL` to another provider of the same network and redeploy |
| Horizon down | Accounts and transactions cannot be looked up, so submissions, decisions and escrow steps are refused, or wait to be confirmed when they were already sent. Signing in and reading go on | Set `HORIZON_URL` to another Horizon of the same network and redeploy. A step that was sent is picked up when it is tried again. The pages in the browser always ask the network's public one, so the wallet check before a submission and the check on `/verify` wait until that is back |
| X token dead | No submission, PASS or new prize is accepted: each reads the post on X first. When X refuses the whole app, nobody can connect an X account either. Prizes already given can still be released | The health report names the status X answered with. 402 means that the credit is used up: add credit at X and keep the credentials. Otherwise make new credentials on the X app and put all four `X_*` values into `.env`, where `pnpm x:check <post id> <account id>` tries them. Then set them on Vercel and redeploy. The `x` part of `/api/health` is ok again after the first look-up that works |
| Post sweep down | No sweep has finished for 8 hours, so a post deleted on X is not noticed, and a campaign whose close was sent and lost takes no posts until its funder presses Close again. A PASS and a new prize still read their own post first | GitHub leaves out many scheduled runs: start the `post-sweep` workflow by hand. When that run fails, its log names the answer: 502 means that X answered for none of the posts (see X token dead), 401 that the repository secret is not the `CRON_SECRET` on Vercel |
| Upstash down | Sign-in and every write answer "briefly unavailable" on both networks. Reading goes on | Check the quota and status at Upstash. A new database needs its `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` on both projects and a redeploy; only the counters start again |
| Account out of XLM | The ledger account stops decisions, the platform accounts stop payouts | Send XLM to the address the health report names. Nothing needs a redeploy |
| Resolver key lost | Payouts go on. In every escrow that names the key, what is left cannot be returned and a prize in dispute can never be settled, so its campaign cannot close | Make a new key in a wallet, set `DEFAULT_DISPUTE_RESOLVER_PUBKEY` to it and redeploy. A campaign created before the change keeps the lost key: tell its funder, and if it is not funded yet, ask for it to be created again |

**Changing a key.** The roles of a deployed escrow cannot change. Change a platform key only while no campaign is open, and keep the old pair until the last escrow that names it is empty. Otherwise the app cannot add or approve payouts in the open campaigns.

| Value | What a thief can do with it | What stops when it changes, and the order |
|---|---|---|
| `PLATFORM_ADMIN_SECRET`, `PLATFORM_OPS_SECRET` | Append, approve or dispute payout lines. Not release or withdraw without the funder's or the resolver's key | New payouts in every open campaign. Finish and close those first. Then make new keys with `pnpm keys:gen --mainnet` and use only these two lines. Send XLM to both accounts and add the USDC trustline to the admin account, signed with its new key; on testnet `pnpm accounts:prepare` does both. Set the two values, run `pnpm preflight` with them, redeploy |
| Resolver key (in a wallet) | Alone, take what is left in a closed campaign and any prize in dispute. With a platform key, take any open budget | First return what closed campaigns still hold (`/admin`, Return remainder) and settle any prize in dispute (`pnpm escrow:direct`), both with the resolver's wallet. Then make a new key in a wallet, set `DEFAULT_DISPUTE_RESOLVER_PUBKEY` to it and redeploy. A campaign created before the change keeps the old key: one that is not funded yet has to be created again. Do not close an open campaign because of this key alone: until the close a thief cannot reach its budget, and from the close on can take the rest before the return is signed. If a platform key may have leaked as well, every open budget can be taken at any time: before anything else, ask each funder to close, and return each budget as soon as it is closed. Where the app does not take the close yet (the deadline has not come, or a post is in review), `pnpm escrow:direct <contract> dispute 0` writes it for the funder to sign, and `withdraw` then writes the return for the resolver's wallet |
| `DECISION_LEDGER_SECRET` | Write false decisions in Proofwork's name | Nothing that is already recorded. Make a new key with `pnpm keys:gen --mainnet`, use only this line, and send XLM to its account. Add its address to `LEDGER_ACCOUNTS` in `src/config/network.ts` and to [Verify a decision yourself](#verify-a-decision-yourself), leave the old one in both, and say there from which day the old account is no longer ours. Then set the value and redeploy |
| `SESSION_SECRET` | Sign in as any wallet, the operator's included | Everybody is signed out once. Change it at once: `openssl rand -base64 48` makes a new one |
| `DATABASE_URL` password | Read and change what the app stores, not what is on Stellar | The app until the new value is set. Change the password at the provider, set it, redeploy, then check decisions and roles against Stellar and the access log |
| `TW_API_KEY` | Use the service in Proofwork's name. It signs nothing | Escrow steps until the new key is set |
| `X_CLIENT_SECRET`, `X_BEARER_TOKEN` | Use the X app's quota | X connections, submissions, PASS decisions and new prizes, until the new values are set and deployed |
| `UPSTASH_REDIS_REST_TOKEN` | Reset or fill the rate limits | Sign-in and writes until the new token is set on both projects |
| `CRON_SECRET` | Start the post sweep and read the health report | The sweep and the full health check until the new value is on Vercel and in the repository secret (`CRON_SECRET_MAINNET` or `CRON_SECRET_TESTNET`) |
| An operator's or reviewer's wallet | Act with its role | A reviewer's: block it on `/admin`. An operator's cannot be blocked there, so take the role away first: `pnpm role:grant G... ops --revoke`, then `pnpm role:grant G... ops` for a new wallet, both with the live `DATABASE_URL` in front. Block the old wallet from the new one, and look in the access log on `/admin` for what it changed |

---

## Project layout

```
src/config     validated environment (server) and public constants
src/db         schema + migrations
src/domain     rubric, reason codes, submission URL rules, funding readiness, wallet proof (a signed message or challenge transaction)
src/escrow     EscrowPort + Trustless Work adapter + in-memory fake
src/ledger     canonical decision record + on-chain commit
src/services   auth, access, campaign, escrow-ops, submission, review, payout, remainder, x-account
src/x          XPort + X adapter (Sign in with X, post-author lookup) + in-memory fake
src/app        /campaigns (funder), /c/[slug] (contributor), /review, /verify/[id], /admin (operator)
src/wallet     browser wallet layer (Wallets Kit), account reads
scripts        keys, account prep, preflight, spike, escrow close and direct calls, role grant, results, evidence dump, X lookup check, notices
tests/unit     unit tests, no network
docs           screenshots from the live run, Sub Rosa integration guide and testnet evidence
```

---

## License

[MIT](LICENSE) for Proofwork's own source. Its dependencies keep their own licences, and the patches to the `@reown` packages fall under Reown's: portions © 2025 Reown, Inc. All Rights Reserved. All notices are in [public/third-party-notices.txt](public/third-party-notices.txt).
