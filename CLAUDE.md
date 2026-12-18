# resy-mcp

MCP server for Resy. Wraps Resy's private web-app API and exposes 16 `resy_*` tools over stdio: search venues, find slots, book/cancel reservations, set their occasion and special request, manage favorites, and Priority Notify subscriptions.

> Resy has no official public API. This server calls the same endpoints the resy.com web app calls. Use at your own discretion.

## Auth (three paths, in priority order)

The client picks an auth path on demand:

1. **`RESY_AUTH_TOKEN`** — direct `x-resy-auth-token` override. Power users / CI. Skips everything else.
2. **`RESY_EMAIL` + `RESY_PASSWORD`** — POSTs `/3/auth/password` (form-encoded), caches the returned `token`.
3. **fetchproxy bootstrap (Pattern B)** — when neither of the above is set, calls `POST https://api.resy.com/3/auth/refresh` through the user's signed-in resy.com tab via `@fetchproxy/server`'s `FetchproxyServer.postJson`. The browser auto-attaches the HttpOnly session cookies; the response body returns `{ token: "..." }` which we use as both `x-resy-auth-token` and `x-resy-universal-auth`. After that, all API calls remain direct Node `fetch` — fetchproxy is invoked once per session bootstrap, never in the hot path. Opt-out with `RESY_DISABLE_FETCHPROXY=1`.

Why Pattern B (one bootstrap call, then direct fetch) instead of Pattern A (every call through fetchproxy)? Resy's session lives in HttpOnly cookies (`localStorage` / `sessionStorage` / `IndexedDB` are auth-empty). The page's only authenticated endpoint that returns a usable token in its response body is `/3/auth/refresh` — so we bridge that one call and run everything else directly.

## Commands

```bash
npm run build          # tsc → dist/ + mcp-utils-bundle → dist/bundle.js
npm test               # typecheck (src + tests) + vitest, mocked fetch, no network
npm run test:watch     # watch mode
npm run test:coverage  # typecheck + v8 coverage with the ratchet thresholds (CI runs this)
npm run smoke          # live read-only probe of /2/user, /3/user/reservations,
                       #   /3/user/favorites, /3/notify — needs real .env
npm run typecheck      # tsc -p tsconfig.test.json (mcp-utils test preset)
```

Run locally (requires built bundle and a populated `.env`):

```bash
node dist/bundle.js
```

## Tool naming

All tools are prefixed `resy_` (16 total). The manifest's `tools[]` array in `manifest.json` is the canonical list.

## Architecture

```
src/
  index.ts              # MCP bootstrap — instantiates ResyClient, registers all
                        #   tool groups, connects stdio transport
  client.ts             # ResyClient: lazy auth (env-token | password | fetchproxy),
                        #   token caching, 401/419/auth-500 → refresh+retry,
                        #   429 Retry-After backoff (2s default, 30s cap)+retry, URLSearchParams vs JSON body
  api-key.ts            # resolveApiKey()/apiKeyAuthorization(): the PUBLIC
                        #   web-app key every api.resy.com call carries. Its own
                        #   leaf module because client.ts imports
                        #   auth-fetchproxy.ts and both need it — reaching back
                        #   into client.ts would be a cycle.
  auth-fetchproxy.ts    # mintTokenViaFetchproxy(): single POST /3/auth/refresh
                        #   through @fetchproxy/server's FetchproxyServer.
                        #   Pattern B — bootstraps a token then closes the
                        #   bridge. Direct Node fetch handles the rest.
  token-cache.ts        # createTokenCache(): the on-disk token cache
                        #   ($MCP_DATA_DIR/.resy-mcp/token.json, 0600) over
                        #   createFileStatePersistence + resolveStateFile.
                        #   Returns null for RESY_AUTH_TOKEN (nothing to skip)
                        #   and when the cache is off; bound to a salted digest
                        #   of the credentials so rotating one discards it
  mcp.ts                # re-exports textResult() from @chrischall/mcp-utils —
                        #   wraps any JSON value as the single-text-block
                        #   CallToolResult every tool returns
  tools/
    user.ts             # resy_get_profile, resy_list_payment_methods
    venues.ts           # resy_search_venues, resy_find_slots, resy_get_venue
                        #   + shared findSlotsAtVenue() helper used by resy_book
    reservations.ts     # resy_list_reservations, resy_cancel, resy_book
                        #   (composite: find → details → book),
                        #   resy_update_reservation (occasion / special request)
    notify.ts           # resy_list_notify, resy_add_notify, resy_remove_notify
    favorites.ts        # resy_list_favorites, resy_add_favorite, resy_remove_favorite

tests/                  # 1:1 mirror of src/, plus the mcp-utils test-kit contract
                        #   tests. Tool tests mock ResyClient.request.
scripts/smoke.ts        # live probe runner (read-only)
```

Each `tools/*.ts` file exports a `registerXxxTools(server, client)` function; `src/index.ts` invokes all of them.

## Environment

```
# All env vars are optional. Pick one of the three auth paths (see above);
# the client tries them in this priority order on first request.

RESY_AUTH_TOKEN=<tk>          # Path 1 (override). x-resy-auth-token, verbatim.
RESY_EMAIL=<addr>             # Path 2. Resy account email.
RESY_PASSWORD=<pass>          # Path 2. Resy account password.
RESY_DISABLE_FETCHPROXY=1     # Opt out of the fetchproxy fallback (Path 3).
RESY_TOKEN_CACHE=false        # Opt out of the on-disk token cache (default on).
RESY_TOKEN_FILE=<path>        # Override the cache path. Defaults to
                              #   $MCP_DATA_DIR/.resy-mcp/token.json.
RESY_CAPTURE_TIMEOUT=<secs>   # Seconds to wait for the page to make an API
                              #   call the bridge can read the token off.
                              #   Defaults to 30. The transport deadline is
                              #   derived from this, never left at the library
                              #   default — see auth-fetchproxy.ts.
RESY_WS_PORT=<port>           # fetchproxy bridge port. Unset leaves it to
                              #   @fetchproxy/server (FETCHPROXY_WS_PORT, else
                              #   37149) — the port the WHOLE fleet shares (the ContextMint Bridge
                              #   extension dials it). Override for local dev,
                              #   test isolation, or a hosted bridged
                              #   registration — this is the variable mcp-host
                              #   names in `bridgePortEnv`.
RESY_API_KEY=<key>            # Optional. PINS the api key, beating both the
                              #   captured one and the compiled-in default.
                              #   Rotation no longer needs it: the key is
                              #   captured off the live page and cached, so
                              #   `RESY_API_KEY > captured > DEFAULT_API_KEY`.
                              #   Set it to pin deliberately, not to recover.
RESY_API_KEY_FILE=<path>      # Override the api-key cache path. Defaults to
                              #   $MCP_DATA_DIR/.resy-mcp/api-key.json. Stores
                              #   the BARE key, never the authorization header
                              #   — see api-key-cache.ts for why that matters.
```

`src/client.ts` loads `.env` from `dirname(import.meta.url)/../.env` (i.e. the repo root next to `dist/`) via `dotenv` with `quiet: true`. Blank values, `undefined`, `null`, and unsubstituted `${FOO}` placeholders are treated as unset. The MCPB manifest / `.mcp.json` pass credentials through `env` instead.

## Testing

Tests live in `tests/` and mirror `src/` 1:1. Run with `npm test`. Tool tests use `createTestHarness` from `@chrischall/mcp-utils/test` (an in-memory MCP harness, no transport); `tests/served.ts` lists the served tools in-process for the contract tests (annotations, `_meta.mint`, packaging — all on the mcp-utils test kit), and `tests/server-boot.test.ts` boots the built `dist/index.js` and `dist/bundle.js` (building first if `dist/` is missing). `vitest.config.ts` (`defineFleetConfig`) enables v8 coverage (text + html) and enforces a RATCHET
floor — thresholds set just under the current numbers rather than the fleet's
100%, because several tool handlers have untested paths. Raise them as coverage
improves; do not lower them. `tests/_setup.ts` (`isolateStateDir` +
`installHomeLeakGuard`) forces the token cache off, pins its paths into a temp
dir, and fails the suite if anything reached the real `~/.resy-mcp`. Fetch
fixtures must be real `Response`s (`tests/fake-response.ts`): the client reads
bodies through `fetchBounded`, which streams `res.body`.

Write a failing test before implementation. Keep tool tests in `tests/tools/<name>.test.ts` and mock `ResyClient.request`.

## Conventions

- All tools are `resy_*`-prefixed.
- Tool return shape: `textResult(data)` (re-exported by `src/mcp.ts` from `@chrischall/mcp-utils`) → `{ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }`. Don't hand-roll the wrapper.
- Every tool sets `openWorldHint: true` (they all call api.resy.com). Read-only tools set `annotations: { readOnlyHint: true, openWorldHint: true }`; every write declares an explicit boolean `destructiveHint` — `false` only when a later call here undoes it (favorites and notify add/remove, and `resy_update_reservation`, which returns the `previous` values it can restore), `true` for `resy_book` and `resy_cancel`. `tests/tool-annotations.test.ts` enforces this and that `manifest.json` `tools[]` matches the served names.
- Form-encoded bodies use `URLSearchParams`; `ResyClient.request` detects the instance and sets `Content-Type: application/x-www-form-urlencoded` automatically. Otherwise it JSON-encodes.
- Times are normalized to `HH:MM` at the MCP boundary even though Resy uses `HH:MM:SS` on the wire.

## Resy API quirks (from live smoke)

- `/3/notify` is **list-only**; POST returns 502. Add goes to `/2/notify`.
- `/3/user/notify` returns HTML, not JSON — use `/3/notify`.
- On `/2/notify`, the field is `num_seats`, **not** `party_size` (which `/3` reservation endpoints use).
- Favorites has no DELETE — `POST /3/user/favorites` toggles via `favorite=1|0`.
- `DELETE /2/notify` needs the **full** spec as query params (`notify_request_id`, `venue_id`, `day`, `num_seats`, `service_type_id`), not just the id. `resy_remove_notify` looks the spec up internally so callers only pass `notify_id`.
- Resy's `scope` query param on `/3/user/reservations` is currently a no-op — all scopes return the same list. `resy_list_reservations` filters by `today` client-side, and its `start` / `end` days the same way, on the venue-local `day` the brief line prints. With either date given, `scope` defaults to `all`; reservations with no `day` are counted in a brief note and returned in `full`.
- Occasion and special request are both written by `POST /2/reservation/special_request` (form-encoded, `resy_token` plus either `occasion` + `occasion_id` or `description`; empty values clear). The write field `description` reads back as `special_request` on `/3/user/reservations`. The web app sends the two as separate requests, so `resy_update_reservation` does too; whether they can be combined is unknown. Setting and clearing `description` was verified live on 2026-12-16; the occasion writes come from the web bundle and have not been called live.
- The occasion ids (`OCCASION_IDS` in `src/tools/reservations.ts`) are the `category_id === 2 && group_id === 6` tags of `GET https://annotation.resy.com/1/tags`, read on 2026-12-16. That host needs a signed-in user (the public api key alone gets a 401), and the server never calls it: the ids are compiled in, so it is not in `mint.yaml`'s `egress.allow`.
- `occasion` can read back as null, `""` or the string `"null"`; all three mean unset.
- `resy_token` is minted fresh on EVERY read of `/3/user/reservations` (verified live 2026-12-16: four reads, four tokens, none of them `rr://…`). A token from one read never matches a later one, so look a reservation up by `reservation_id` (`findReservation`) and write with the token that read returned, as `resy_cancel` and `resy_update_reservation` do.
- Slot times come back without a timezone offset (restaurant-local); `extractHHMM` parses the string directly to avoid TZ-shifting via `new Date()`.
- `resy_book` flow: `findSlotsAtVenue` → `GET /3/details?config_id=...` for the `book_token` → `POST /3/book` with `struct_payment_method`. Default payment method is resolved from `/2/user` if `payment_method_id` is omitted. It books only the exact slot a preview showed. `terms_token` is `bookingTermsToken()`, a fingerprint of the slot type and the raw `/3/details` cancellation/payment blocks (golden vectors pin its bytes — it is in the confirm-token payload). How the slot is pinned depends on the rail (fleet-audit#1103): on the **elicitation** rail the call must carry `desired_time` + `slot_type` (several seatings share a time, each with its own fees) + `terms_token`, else it re-previews without prompting; on the **token** rail the preview itself is phase 1 (it carries the `confirmToken`, whose payload binds time, slot type and terms token), and confirming needs only `desired_time` + `confirmToken` — any drift is `DRAFT_CHANGED`. A token call without the exact time (none, or a closest match) re-previews without spending the token.
- **Confirmations** (`resy_book`, `resy_cancel`): `resy_cancel` uses mcp-utils' shared `confirmWrite` kit (binds the `POST /3/cancel` by `reservation_id`, the reservation as read and the preview, on both rails; the `resy_token` is left out because it is new on every read). `resy_book` keeps `requireConfirmationWithFallback` + `confirmationFromEnv` directly, because `confirmWrite` also binds the displayed preview and the book preview legitimately differs between the phases (`requested_time`, the closest/changed notes, other slots), which would make every two-value confirm `DRAFT_CHANGED`; it passes an explicit elicitation `binding` over the same payload instead, and predicts the rail with `confirmsByToken` (tested against the library for every capability shape). A client that supports elicitation gets a prompt (unless `MCP_CONFIRM_ELICITATION=off`); one that cannot be prompted gets the two-step token flow (phase 1 returns `status: "confirmation-required"`, the preview and a `confirmToken`; phase 2 repeats the call with it), governed by `MCP_CONFIRM_MODE` / `MCP_CONFIRM_TTL_SECONDS` / `MCP_CONFIRM_SECRET`. The token binds a payload rebuilt from a fresh read on every call (`resy_book`: venue, date, party size, slot time + type, terms token, payment id, `allow_duplicate`; `resy_cancel`: the reservation looked up by `reservation_id`), so a change between the phases is refused as `DRAFT_CHANGED`. The pinned-slot and duplicate guards run around the gate. The `resy_book` payload shape is a wire contract: change it and every approval in flight across the deploy is refused as `DRAFT_CHANGED`.

## Plugin / Marketplace

```
.claude-plugin/
  plugin.json       # Claude Code plugin manifest (points at ./.mcp.json + ./skills/)
  marketplace.json  # Marketplace catalog entry
.mcp.json           # MCP client config for plugin installs (launches the published package: npx -y resy-mcp)
manifest.json       # MCPB / Claude Desktop user-config + tool catalog
server.json         # modelcontextprotocol/registry entry (OIDC publish)
skills/resy/SKILL.md  # Claude Code skill — teaches Claude when/how to use the tools
skills/resy-fpx/SKILL.md  # Claude Code skill — direct-API/fpx access patterns
docs/submissions/   # Manual-submission copy for mcpservers.org + clau.de
```

## Registry surface

When release-please cuts a release, the `publish` job in `.github/workflows/release-please.yml` runs the `chrischall/workflows/.github/actions/mcp-publish` composite action, fanning out to: npm (with provenance), GitHub Releases (`.skill` + `.mcpb` artifacts), `modelcontextprotocol/registry` (OIDC), and ClawHub (only if `CLAWHUB_TOKEN` is set). PulseMCP auto-ingests from the MCP Registry weekly. Two registries need a one-time manual browser submission: `mcpservers.org/submit` and `clau.de/plugin-directory-submission` — see `docs/submissions/README.md`.

## Publishing and versioning

`server.json`'s 100-character description cap, the version-bearing files, and "release-please owns versions — never hand-bump or tag" are fleet rules: see `docs/fleet-conventions.md` in [`chrischall/workflows`](https://github.com/chrischall/workflows). `tests/packaging.test.ts` (`checkPackaging` / `checkReleaseFiles`) enforces them here. The `.mcpb` is packed from the `mcp-publish` allowlist (manifest.json, package.json, dist/bundle.js, LICENSE) — there is no `.mcpbignore`.

### Release workflow

Commits land on `main` via PR. release-please (`.github/workflows/release-please.yml`) opens or updates a `chore(main): release X.Y.Z` PR whenever Conventional-Commit messages (`feat:`, `fix:`, etc.) accumulate. Merging the release PR creates the tag and a GitHub Release; the `publish` job then packs the `.mcpb` bundle and `.skill` archive, publishes to npm with provenance, and pushes to the MCP Registry.

<!-- pr-workflow:v3 -->
## Pull requests & release notes

Fleet policy — Conventional-Commit PR titles, labels, the auto-review /
auto-merge ladder, auto-review follow-up issues, PR timing, and release PRs —
lives in `~/.claude/CLAUDE.md`. Don't restate it here; the copies drifted.

Shared technical conventions (publishing, bundling, versioning guards,
write-verification, transport archetypes, testing traps) live in
[`chrischall/workflows`](https://github.com/chrischall/workflows):
`docs/fleet-conventions.md`, plus `README.md` for the CI pipeline contract.

## Gotchas

- **ESM + NodeNext**: imports must use `.js` extensions even for `.ts` source files (e.g. `import { ResyClient } from './client.js'`).
- **Bundle vs tsc output**: `dist/bundle.js` is the entry point everywhere (bin, manifest, .mcp.json). It is produced by `npm run bundle` (`mcp-utils-bundle --no-zod-alias`) — `tsc` alone is not enough. `npm run build` does both. `--no-zod-alias` is deliberate: the default `zod/v4` alias pulls a second, CommonJS copy of zod into the bundle (1.9 MB → 2.95 MB) for no behaviour change.
- **stdio transport**: the server logs warnings/banners to **stderr** only — stdout is reserved for JSON-RPC. `dotenv` is loaded with `quiet: true` so it doesn't print to stdout either.
- **Bridge tokens lapse after a day**: a token minted through fetchproxy is stored with a 24h `expiresAt` (`BRIDGE_TOKEN_TTL_MS`), so a resy.com sign-out or account switch in the browser is picked up by the next day's re-mint instead of never. Password-login and `RESY_AUTH_TOKEN` tokens are kept until Resy refuses them. The cache binding for bridge tokens is versioned (`fetchproxy:ttl` in `src/token-cache.ts`), so a forever-stamped bridge token cached by an older release is discarded on upgrade rather than restored as written; bump that binding again if the stored token's meaning ever changes. Trade-off: a host with no browser at all keeps access for at most a day after the last bridge mint — such hosts should use `RESY_EMAIL`/`RESY_PASSWORD` or `RESY_AUTH_TOKEN`. The account identity is not stored with the token; instead the `resy_book` and `resy_cancel` previews show `account` (the `em_address` from `/2/user`), and in `resy_cancel` that label is best-effort — a failed `/2/user` read omits it instead of failing the cancel.
- **Auth retry is narrow**: only `401`, `419`, or a `500` matching `\b(unauthorized|auth[_\s-]?token|authentication)\b` triggers a token refresh. A `500` mentioning `book_token expired` is a different failure and is *not* retried. The auth-shaped `500` replay is GET-only: on a write (e.g. `POST /3/book`) a 500 is ambiguous — Resy may have acted — so it throws an outcome-UNKNOWN `ResyApiError` with no re-mint or replay. A CDN/WAF refusal page (any status, 401 included — `detectEdgeBlock` on the body + headers, checked in `timedFetch` via `assertNotEdgeBlocked` while the body is still readable) throws `EdgeBlockedError` before any of that: no re-mint, no replay, and the healthcheck reports `edge_blocked`.
- **Auth retry re-runs path selection.** On a 401 (or a 419 / auth-shaped 500, which `request()` re-wraps as a 401), `TokenManager.withAuth` clears the token and replays through its single-flight refresh, which re-invokes the same three-path selector — so if the original token came from fetchproxy, the retry mints a fresh one via fetchproxy too, and a burst of 401s mints once. The selector doesn't pin to whichever path won the first time; an env-var change between calls would be picked up at retry time.
- **429 retry**: a single retry after Resy's `Retry-After` (delta-seconds; 2s when absent or unparseable, capped at 30s), then surface the error. The retry runs through `TokenManager.withAuth` like the first attempt, so a 401 on it still re-mints once.
- **Request timeout**: every api.resy.com round trip runs under a 30s per-attempt `AbortSignal.timeout`, combined with the MCP caller's cancellation (ambient via mcp-utils). A non-GET that timed out or was cancelled in flight reports its outcome as UNKNOWN; one cancelled before it was sent is refused by mcp-utils' `refuseIfWriteCancelled` (kind `not_sent`: nothing changed); `resy_book` booking calls also refuse when a reservation already exists at that venue/date (`allow_duplicate` overrides), so a retry after a lost response can't double-book.
- **`resy_cancel` response is undocumented**: the tool returns `{ cancelled, outcome, raw }` — `cancelled` is always a boolean (never null; its contract since 1.0) and `outcome` is `cancelled` / `not_cancelled` / `unknown`. An explicit failure signal (`ok: false`, status matching `fail|error|denied`, or an `error*` field) is `not_cancelled`; an explicit success (`ok: true` or a status matching `cancel`) is `cancelled`. Anything else — including an empty body — is settled by re-reading `/3/user/reservations`: `cancelled` only if the reservation is gone, `not_cancelled` (with a `note`) if it is still listed, and `unknown` (`cancelled: false` plus a `note`) when the re-read fails. A `reservation_id` that is not in the list is refused before any confirmation.
- **`resy_update_reservation` never trusts the POST**: the response body's shape is unknown, so a 2xx is not success and an error is not failure (the client also throws on a 2xx with a non-JSON body). The outcome per field comes from re-reading the reservation by `reservation_id`: `updated` (reads back as requested), `not_updated` (still the old value), or `unknown` (re-read failed, or a third value). Both fields are always attempted; POST errors are returned in `errors`, and the call throws only when every POST failed and nothing changed.
- **Slot tokens expire fast** — `resy_find_slots` returns `config_token`s that must be exchanged for a `book_token` (via `GET /3/details`) and then booked promptly. `resy_book` does the whole chain in one call.
- **Notify date window** ≈ 30 days. Resy rejects dates outside this window with an API error.
- **No write tests against live API.** `npm run smoke` is read-only by design. Verify write paths (`resy_book`, `resy_cancel`, `resy_update_reservation`, favorites toggles, notify add/remove) only via mocked unit tests unless you're knowingly mutating real account state.
