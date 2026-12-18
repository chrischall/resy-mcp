import { z } from 'zod';
import {
  callerAcceptsFormElicitation,
  CONFIRM_FLOW_SENTENCE,
  confirmationFromEnv,
  confirmKeyFromEnv,
  confirmTtlFromEnv,
  confirmWrite,
  confirmTokenParam,
  extractTime,
  normalizeTime,
  requireConfirmationWithFallback,
  toolAnnotations,
  BRIEF_MAX,
  briefDate,
  briefFlat,
  briefResult,
  briefWindowParams,
  escapeBriefTitle,
  inBriefWindow,
  NO_DATE,
  todayIso,
} from '@chrischall/mcp-utils';
import type { McpServer } from '@modelcontextprotocol/server';
import type { ResyClient } from '../client.js';
import { minifiedResult } from '../mcp.js';
import { findSlotsAtVenue, type FormattedSlot } from './venues.js';
import { BOOK_META, CANCEL_META, RESERVATIONS_META, UPDATE_RESERVATION_META } from './hints.js';

/**
 * Real Resy shape from GET /3/user/reservations (verified via smoke):
 *   { reservations: [...], venues: { "<id>": {...} }, metadata: {...} }
 * The `venues` map is keyed by venue id as a string; venue.name lives there,
 * NOT inline on each reservation.
 */
interface RawReservation {
  resy_token?: string;
  reservation_id?: number;
  venue?: { id?: number };
  day?: string; // YYYY-MM-DD
  time_slot?: string; // "19:30:00"
  num_seats?: number;
  config?: { type?: string };
  occasion?: string | null;
  special_request?: string | null;
  cancellation?: {
    allowed?: boolean;
    fee?: { amount?: number; applies?: boolean; date_cut_off?: string };
  };
}

interface ReservationsResponse {
  reservations?: RawReservation[];
  venues?: Record<string, { name?: string }>;
}

/**
 * Trim trailing seconds from Resy's HH:MM:SS for caller-facing output.
 * Backed by the fleet-shared `extractTime` — both pull a leading `HH:MM`
 * and return `''` on empty input (identical for Resy's `HH:MM[:SS]` times).
 */
function trimSeconds(t: string | undefined): string {
  return extractTime(t);
}

function formatReservation(
  r: RawReservation,
  venues: Record<string, { name?: string }>
): {
  resy_token: string;
  reservation_id: number | undefined;
  venue_id: number | undefined;
  venue_name: string;
  date: string;
  time: string;
  party_size: number;
  type: string;
  occasion: string | null;
  special_request: string | null;
  cancellable: boolean;
  cancellation_fee?: number;
} {
  const venueId = r.venue?.id;
  const venueName = venueId !== undefined ? venues[String(venueId)]?.name : undefined;
  const fee = r.cancellation?.fee;
  return {
    resy_token: r.resy_token ?? '',
    reservation_id: r.reservation_id,
    venue_id: venueId,
    venue_name: venueName ?? 'Unknown',
    date: r.day ?? '',
    time: trimSeconds(r.time_slot),
    party_size: r.num_seats ?? 0,
    type: r.config?.type ?? 'Dining Room',
    occasion: r.occasion ?? null,
    special_request: r.special_request ?? null,
    cancellable: r.cancellation?.allowed ?? false,
    ...(fee?.applies && fee.amount !== undefined ? { cancellation_fee: fee.amount } : {}),
  };
}

/**
 * The upcoming/past boundary as YYYY-MM-DD, for client-side scope filtering
 * (Resy's `scope` query param is a no-op — all scopes return the same list).
 *
 * NOT the server's local date: hosted, the process runs in UTC, so from 8pm
 * EDT onward "today" was already tomorrow and tonight's booking was filed
 * under "past" (fleet-audit#228). A reservation's `day` is venue-local and
 * the venue's zone isn't in the payload, so this is the date in the EARLIEST
 * zone on Earth (UTC-12, "Anywhere on Earth"): a day only counts as past once
 * it has ended everywhere, so a booking is never hidden while its evening can
 * still be ahead. The cost is at most a few hours in which yesterday's
 * reservation is still listed as upcoming — the safe direction.
 */
function upcomingBoundaryYMD(): string {
  // `Etc/GMT+12` is UTC-12 (the IANA sign is inverted).
  return todayIso({ timeZone: 'Etc/GMT+12' });
}

/**
 * One reservation as one line, `<venue> <HH:MM>, party of <n> — <ISO date | no
 * date> — <booked|past>`, at most {@link BRIEF_MAX} (120) characters as a
 * WHOLE: everything after the venue name is this server's own bounded text, so
 * the name (the one third-party field) is what shortens — which is why this
 * composes the line itself rather than through mcp-utils' `briefLine`, whose
 * title is cut from the END and would drop the time and party size first. The
 * name is flattened and escaped by the shared `briefFlat` / `escapeBriefTitle`
 * BEFORE it is measured, so a venue can never pass itself off as a note line
 * (`-- none`) and the escape never pushes the line past 120. The date is the
 * venue-local `day` plus the slot time when Resy gives one; "past" uses the
 * same Anywhere-on-Earth boundary as `scope`, so the two never disagree about
 * which reservations are still ahead.
 */
export function briefLine(r: ReturnType<typeof formatReservation>, today: string): string {
  const when = r.date ? (r.time ? `${r.date}T${r.time}` : r.date) : 'no date';
  const status = r.date && r.date < today ? 'past' : 'booked';
  const rest = `${r.time ? ` ${r.time}` : ''}, party of ${r.party_size} — ${when} — ${status}`;
  const room = BRIEF_MAX - rest.length;
  const raw = escapeBriefTitle(briefFlat(r.venue_name) ?? '(untitled)');
  const name = raw.length > room ? `${raw.slice(0, Math.max(room - 1, 0))}…` : raw;
  return `${name}${rest}`;
}

/**
 * The brief answer (mcp-utils' `briefResult`): the lines inside the fleet
 * untrusted-data envelope as `data: string[]`, minified, note first — `-- none`
 * when there is nothing. Resy answers the whole reservation list in one
 * response (no paging), so there is no `-- N of M shown` / `-- more` note.
 * `undated` is how many reservations a date range left out for having no day;
 * they are counted in one leading note, never dropped silently.
 */
export function briefResponse(lines: string[], undated = 0): ReturnType<typeof briefResult> {
  return briefResult(lines, {
    whoWrote: 'Venue names are written by the restaurants on Resy.',
    ...(undated > 0 ? { header: [`${undated} with no date, not in this range`] } : {}),
  });
}

// ─── resy_book helpers ────────────────────────────────────────────────

function toMinutes(t: string): number {
  const [h, m] = t.split(':').map((n) => Number(n));
  return h * 60 + (m || 0);
}

interface SlotSelection {
  /** The slot that would be booked, or `undefined` when the caller must pick
   *  (an exact `desiredTime` was requested, wasn't available, and closest-time
   *  fallback wasn't explicitly allowed). */
  chosen?: FormattedSlot;
  /** True when we fell back to the nearest slot instead of an exact match
   *  (only ever set when `allowClosest` was true). Surfaced in the preview so
   *  a booking is an informed one. */
  isClosest: boolean;
}

/** Case- and whitespace-insensitive comparison of Resy seating types
 *  ("Dining Room" vs "dining room"). */
function sameSlotType(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Select which slot `resy_book` would book — WITHOUT silently substituting a
 * different time, or a different seating type, for a requested one.
 *
 * Resy often lists several slots at the same time with different
 * `config.type` values (Dining Room / Bar / Patio / Counter), each with its
 * own fees, so when `slotType` is given only slots of that type are
 * candidates (fleet-audit#225).
 *
 *  - No `desiredTime`      → first available candidate (caller wants "any").
 *  - Exact match found     → that slot.
 *  - Exact match missing:
 *      - `allowClosest`    → nearest-by-minute candidate, flagged `isClosest`.
 *      - otherwise         → `chosen: undefined` — the tool returns the
 *                            available slots and asks the caller to pick,
 *                            rather than booking a slot they didn't ask for.
 */
function selectSlot(
  slots: FormattedSlot[],
  desiredTime: string | undefined,
  allowClosest: boolean,
  slotType?: string
): SlotSelection {
  const candidates =
    slotType === undefined ? slots : slots.filter((s) => sameSlotType(s.type, slotType));
  if (candidates.length === 0) return { chosen: undefined, isClosest: false };
  if (!desiredTime) return { chosen: candidates[0], isClosest: false };
  const exact = candidates.find((s) => s.time === desiredTime);
  if (exact) return { chosen: exact, isClosest: false };
  if (!allowClosest) return { chosen: undefined, isClosest: false };
  const desired = toMinutes(desiredTime);
  const closest = candidates.reduce((best, s) =>
    Math.abs(toMinutes(s.time) - desired) < Math.abs(toMinutes(best.time) - desired) ? s : best
  );
  return { chosen: closest, isClosest: true };
}

/** JSON with object keys sorted at every level, so the same terms always
 *  serialise identically regardless of the order Resy sends keys in. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .filter((k) => obj[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * A short fingerprint of the terms a booking commits the card to: the seating
 * type plus the raw cancellation and payment blocks from GET /3/details. The
 * preview returns it and the confirm-token payload binds it; on the elicitation
 * rail a booking call must also feed it back. Either way a booking goes ahead
 * only when the freshly fetched slot still has the same fingerprint — so a fee
 * added (or a different seating substituted) between preview and booking
 * re-previews instead of booking (fleet-audit#225/#226).
 *
 * Change detection, not security: a 64-bit FNV-1a over the stable JSON, so it
 * runs anywhere (Node or a Worker) without a crypto import.
 *
 * Deliberately NOT mcp-utils' `hashConfirmPayload` (fleet-audit #1103): that is
 * SHA-256/base64url over a type-tagged canonical form, so every token it made
 * would differ from the ones this has always produced. The token is a wire
 * contract — it is echoed by the caller on the elicitation rail and folded into
 * the confirm-token payload — so swapping the hash would refuse every preview and approval in
 * flight across the deploy. Golden vectors in reservations.test.ts pin it.
 */
export function bookingTermsToken(
  slotType: string,
  cancellation: unknown,
  payment: unknown
): string {
  const input = stableStringify({ slot_type: slotType, cancellation: cancellation ?? null, payment: payment ?? null });
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of new TextEncoder().encode(input)) {
    hash = ((hash ^ BigInt(byte)) * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/**
 * The slot's cancellation block from GET /3/details. Only `fee` is read
 * field-by-field (to phrase the preview note); the whole block is passed
 * through raw, because its shape is undocumented and a partial read is how
 * the terms went missing in the first place (fleet-audit#226).
 */
interface DetailsCancellation {
  fee?: { amount?: number; applies?: boolean; date_cut_off?: string };
  [key: string]: unknown;
}

interface BookingDetails {
  book_token: string;
  venue_name: string;
  venue_url: string;
  slot_type: string;
  /** Raw `cancellation` block (no-show/cancel fee, cut-off, policy text), or null when absent. */
  cancellation: DetailsCancellation | null;
  /** Raw `payment` block (amounts, deposit, config.type), or null when absent. */
  payment: Record<string, unknown> | null;
}

async function getBookingDetails(
  client: ResyClient,
  args: { config_token: string; date: string; party_size: number; slot_type_fallback: string }
): Promise<BookingDetails> {
  const params = new URLSearchParams({
    config_id: args.config_token,
    day: args.date,
    party_size: String(args.party_size),
  });
  const details = await client.request<{
    book_token?: { value?: string };
    venue?: { name?: string; venue_url_slug?: string; location?: { url_slug?: string } };
    config?: { type?: string };
    cancellation?: DetailsCancellation;
    payment?: Record<string, unknown>;
  }>('GET', `/3/details?${params.toString()}`);

  const token = details.book_token?.value;
  if (!token) throw new Error('Resy did not return a book_token for this slot');

  const citySlug = details.venue?.location?.url_slug ?? 'new-york-ny';
  const venueSlug = details.venue?.venue_url_slug ?? '';
  return {
    book_token: token,
    venue_name: details.venue?.name ?? 'Restaurant',
    venue_url: venueSlug
      ? `https://resy.com/cities/${citySlug}/${venueSlug}`
      : 'https://resy.com',
    slot_type: details.config?.type ?? args.slot_type_fallback,
    cancellation: details.cancellation ?? null,
    payment: details.payment ?? null,
  };
}

/** A one-line fee warning for the preview note, or '' when no fee is stated. */
function cancellationFeeNote(c: DetailsCancellation | null): string {
  const fee = c?.fee;
  if (!fee || fee.applies === false || typeof fee.amount !== 'number' || fee.amount <= 0) return '';
  return (
    ` A cancellation/no-show fee of ${fee.amount} applies` +
    (fee.date_cut_off ? ` if cancelled after ${fee.date_cut_off}` : '') +
    ' — see cancellation_policy.'
  );
}

/** A resolved payment method: always an id, plus the brand and last-4 when
 *  Resy exposes them (so the booking preview can show WHICH card would be
 *  charged). */
interface ResolvedPayment {
  id: number;
  brand?: string;
  last4?: string;
}

interface RawPaymentMethod {
  id?: number;
  is_default?: boolean;
  brand?: string;
  last_four?: string | number;
  display?: string;
}

/** Pull the trailing 4 digits Resy surfaces for a card, from whichever field
 *  it uses (`last_four`, or embedded in a `display` label like "Visa •••• 4242"). */
function paymentLast4(m: RawPaymentMethod): string | undefined {
  if (m.last_four !== undefined && m.last_four !== null && `${m.last_four}` !== '') {
    return `${m.last_four}`.slice(-4);
  }
  const fromDisplay = m.display?.match(/(\d{4})(?!.*\d)/);
  return fromDisplay ? fromDisplay[1] : undefined;
}

/**
 * Resolve the card a booking would charge from the user's saved methods
 * (GET /2/user), with its brand and last-4 when Resy exposes them.
 *
 * - No `requestedId` → the default method (or the first). Throws a clear
 *   user-facing error if none are on file.
 * - A `requestedId` → that method, looked up the same way, so the preview shows
 *   "visa •••• 4242" rather than a bare id; an id that is not on file is
 *   refused here rather than sent to Resy (fleet-audit#1101).
 */
async function resolvePaymentMethod(
  client: ResyClient,
  requestedId: number | undefined
): Promise<{ payment: ResolvedPayment; account: string | undefined }> {
  const user = await client.request<ResyUserSummary>('GET', '/2/user');
  const methods = user.payment_methods ?? [];
  let method: RawPaymentMethod | undefined;
  if (requestedId !== undefined) {
    method = methods.find((m) => m.id === requestedId);
    if (!method) {
      throw new Error(
        `unknown payment_method_id ${requestedId} — it is not one of your saved cards; see resy_list_payment_methods.`
      );
    }
  } else {
    method = methods.find((m) => m.is_default) ?? methods[0];
  }
  if (!method?.id) {
    throw new Error('No payment method on file. Add one at resy.com/account before booking.');
  }
  const last4 = paymentLast4(method);
  return {
    payment: {
      id: method.id,
      ...(method.brand ? { brand: method.brand } : {}),
      ...(last4 ? { last4 } : {}),
    },
    account: accountLabel(user),
  };
}

/** The slice of GET /2/user the write previews read. */
interface ResyUserSummary {
  em_address?: string;
  payment_methods?: RawPaymentMethod[];
}

/**
 * Which Resy account a write would act as — its email — for the booking and
 * cancel previews. The token may have been lifted from a browser that has since
 * switched accounts, so the user should see whose reservation this is before
 * approving (fleet-audit#683).
 */
function accountLabel(user: ResyUserSummary): string | undefined {
  return typeof user.em_address === 'string' && user.em_address !== '' ? user.em_address : undefined;
}

type FoundReservation = ReturnType<typeof formatReservation>;

/**
 * One reservation from the user's list, by `reservation_id` — never by
 * `resy_token`: Resy mints a new token on every read, so one from an earlier
 * read never matches. A write uses the token this read returns. Read-only;
 * `undefined` when the id is not in the list.
 */
async function findReservation(
  client: ResyClient,
  reservationId: number
): Promise<FoundReservation | undefined> {
  const data = await client.request<ReservationsResponse>('GET', '/3/user/reservations');
  const match = (data.reservations ?? []).find((r) => r.reservation_id === reservationId);
  return match ? formatReservation(match, data.venues ?? {}) : undefined;
}

/**
 * The user's reservations at `venueId` on `date` — the duplicate check a
 * `resy_book` booking call runs before POST /3/book. A booking POST that outlives
 * the MCP client's tool-call timeout reports failure to the model while it
 * completes on Resy's side; the natural retry would book a second table
 * (fleet-audit#227). Read-only.
 */
async function findReservationsAtVenueOnDate(
  client: ResyClient,
  venueId: number,
  date: string
): Promise<Array<ReturnType<typeof formatReservation>>> {
  const data = await client.request<ReservationsResponse>('GET', '/3/user/reservations');
  const venues = data.venues ?? {};
  return (data.reservations ?? [])
    .filter((r) => r.venue?.id === venueId && r.day === date)
    .map((r) => formatReservation(r, venues));
}

// ─── resy_update_reservation helpers ──────────────────────────────────

/**
 * Resy's occasion tags: the `category_id === 2 && group_id === 6` entries of
 * `GET https://annotation.resy.com/1/tags`, read from the signed-in web app on
 * 2026-12-16. Compiled in rather than fetched: they are fixed site-wide tags,
 * and fetching them would add a second host at runtime. If Resy ever renumbers
 * them, the re-read after the write is what reports it.
 */
const OCCASION_IDS = {
  Anniversary: 149470,
  Birthday: 149474,
  Business: 149476,
  Graduation: 149480,
} as const;

type EditableField = 'occasion' | 'special_request';
type FieldOutcome = 'updated' | 'not_updated' | 'unknown';

/** The two writable fields as read. An unset occasion can read back as null,
 *  "" or the string "null"; all three become null, as in the web app. */
function editableFields(r: FoundReservation): Record<EditableField, string | null> {
  return {
    occasion: r.occasion && r.occasion !== 'null' ? r.occasion : null,
    special_request: r.special_request || null,
  };
}

/** Equal up to surrounding whitespace and line endings; null and "" are both unset. */
function sameText(a: string | null, b: string | null): boolean {
  const norm = (t: string | null) => (t ?? '').replace(/\r\n?/g, '\n').trim();
  return norm(a) === norm(b);
}

/** How every gated write here asks for approval (see MCP_CONFIRM_MODE in the README). */
const CONFIRM_FLOW = CONFIRM_FLOW_SENTENCE;

/**
 * Which confirmation rail a gate built from `gateOptions` will take for this
 * caller: `true` for the two-step confirmToken flow, `false` for an
 * elicitation prompt (or a refusal under MCP_CONFIRM_MODE=refuse).
 *
 * resy_book has to know BEFORE calling the gate, because the rails pin the
 * slot differently (fleet-audit#1103). This mirrors the test inside
 * mcp-utils' requireConfirmationWithFallback; reservations.test.ts drives both
 * through every capability shape and fails if they ever disagree (#263).
 * Disagreement would not be unsafe either way — every path still books only
 * through a bound gate — but it would cost the caller a re-preview.
 */
export function confirmsByToken(ctx: unknown, gateOptions: { tokenFallback?: unknown }): boolean {
  return gateOptions.tokenFallback !== undefined && callerAcceptsFormElicitation(ctx) === false;
}

const reservationIdArg = z
  .number()
  .int()
  .positive()
  .describe('From resy_list_reservations or resy_book. (Not the resy_token, which changes on every read.)');

function reservationNotFound(reservationId: number): Error {
  return new Error(
    `Reservation ${reservationId} was not found; nothing was changed. ` +
      'Take the reservation_id from resy_list_reservations.'
  );
}

// ─── tool registrations ───────────────────────────────────────────────

export function registerReservationTools(
  server: McpServer,
  client: ResyClient
): void {
  server.registerTool(
    'resy_list_reservations',
    {
      description:
        "List the user's Resy reservations. Defaults to upcoming; pass scope=\"past\" or \"all\" to broaden, or start/end for the reservations on certain days (tonight, this weekend, last month). Each result includes the reservation_id that resy_cancel and resy_update_reservation take, plus occasion/special_request/cancellability.",
      _meta: RESERVATIONS_META,
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: z.object({
        scope: z.enum(['upcoming', 'past', 'all']).optional().describe(
          'Default "upcoming", or "all" when start or end is given. An explicit scope narrows the date range further.'
        ),
        ...briefWindowParams(),
        view: z.enum(['full', 'brief']).optional().describe(
          '"full" (default) returns each reservation as JSON; "brief" returns one line per reservation: ' +
            '<venue> <HH:MM>, party of <n> — <YYYY-MM-DDTHH:MM or "no date"> — <booked|past>, ' +
            'inside the untrusted-data envelope as data: string[] (venue names are third-party text); "-- none" when there are none. ' +
            'With start or end, reservations that have no date are counted in one "-- " note line; "full" returns them with an empty date.'
        ),
      }),
    },
    async ({ scope, start, end, view }) => {
      if (start !== undefined && end !== undefined && start > end) {
        throw new Error(`start (${start}) is after end (${end}); pass the earlier day as start.`);
      }
      const ranged = start !== undefined || end !== undefined;
      // A range already says which days are wanted, so it is not also cut at today.
      const scopeResolved = scope ?? (ranged ? 'all' : 'upcoming');
      const data = await client.request<ReservationsResponse>(
        'GET',
        '/3/user/reservations'
      );
      const venues = data.venues ?? {};
      const today = upcomingBoundaryYMD();
      const inScope = (r: RawReservation): boolean => {
        if (scopeResolved === 'all') return true;
        const day = r.day ?? '';
        // YYYY-MM-DD strings compare lexicographically = chronologically
        return scopeResolved === 'upcoming' ? day >= today : day < today;
      };
      const all = data.reservations ?? [];
      // Resy has no date filter, but it sends the whole list in one response,
      // so filtering here misses nothing. A reservation with no day cannot be
      // placed in or out of a range: brief counts them, full returns them.
      const undated = (r: RawReservation): boolean => ranged && briefDate(r.day) === NO_DATE;
      const matches = (r: RawReservation): boolean => inScope(r) && inBriefWindow(r.day, start, end);
      if (view === 'brief') {
        return briefResponse(
          all.filter(matches).map((r) => briefLine(formatReservation(r, venues), today)),
          all.filter(undated).length
        );
      }
      const filtered = all.filter((r) => undated(r) || matches(r));
      return minifiedResult(filtered.map((r) => formatReservation(r, venues)));
    }
  );

  server.registerTool(
    'resy_cancel',
    {
      description:
        'Cancel a Resy reservation by its reservation_id (from resy_list_reservations or resy_book). ' +
        'The confirmation preview shows the Resy account, venue, date, time, party size, and any cancellation fee. ' +
        CONFIRM_FLOW +
        ' Once confirmed, the result carries `cancelled` (boolean: true only when the cancellation is confirmed) and ' +
        '`outcome` ("cancelled", "not_cancelled", or "unknown"). On "unknown", `cancelled` is false but the ' +
        'reservation MAY have been cancelled — check resy_list_reservations before retrying.',
      _meta: CANCEL_META,
      annotations: {
        ...toolAnnotations({ title: 'Cancel a Resy reservation', readOnly: false, openWorld: true }),
        destructiveHint: true,
      },
      inputSchema: z.object({
        reservation_id: reservationIdArg,
        confirmToken: confirmTokenParam,
      }),
    },
    async ({ reservation_id, confirmToken }, ctx) => {
      // Look up (read-only) what would be cancelled, on EVERY call: it is the
      // preview the user confirms, and re-reading it on the token phase means a
      // change in between (a fee appearing) is refused as DRAFT_CHANGED.
      const info = await findReservation(client, reservation_id);
      if (!info) throw reservationNotFound(reservation_id);
      // The account label is informational, so a failed /2/user read leaves it
      // out rather than failing the cancel (the confirm phase included).
      const account = await client
        .request<ResyUserSummary>('GET', '/2/user')
        .then(accountLabel, () => undefined);
      const preview = {
        preview: true,
        cancelled: false,
        note:
          'Nothing has been cancelled yet.' +
          (info.cancellation_fee !== undefined
            ? ` A cancellation fee of ${info.cancellation_fee} applies.`
            : ''),
        reservation_id,
        ...(account ? { account } : {}),
        venue_name: info.venue_name,
        date: info.date,
        time: info.time,
        party_size: info.party_size,
        cancellable: info.cancellable,
        ...(info.cancellation_fee !== undefined ? { cancellation_fee: info.cancellation_fee } : {}),
      };
      // The shared confirm kit: binds the POST it will send (naming the
      // reservation by id, because the resy_token in the real body is new on
      // every read and would make every confirm DRAFT_CHANGED), the reservation
      // as just read (so a fee appearing in between is DRAFT_CHANGED) and the
      // preview shown — on BOTH rails, so an accepted prompt is tied to this
      // reservation as shown too (fleet-audit#1104).
      const gate = await confirmWrite(ctx, {
        tool: 'resy_cancel',
        action: 'resy.cancel',
        summary: 'Cancel this Resy reservation',
        message: 'Review and confirm this cancellation:',
        account: undefined,
        target: String(reservation_id),
        request: { method: 'POST', path: '/3/cancel', body: { reservation_id } },
        payload: {
          reservation: {
            venue_id: info.venue_id,
            date: info.date,
            time: info.time,
            party_size: info.party_size,
            cancellable: info.cancellable,
            cancellation_fee: info.cancellation_fee,
          },
        },
        preview,
        confirmToken,
      });
      if (gate) return gate;

      const body = new URLSearchParams({ resy_token: info.resy_token });
      const raw = await client.request<Record<string, unknown> | null>(
        'POST',
        '/3/cancel',
        body
      );
      // Resy's cancel response shape isn't documented, and an empty 2xx body
      // arrives as null. Obvious failure / success signals are taken at their
      // word; callers always get `raw` for the truth.
      const data = raw ?? {};
      const status = typeof data.status === 'string' ? data.status.toLowerCase() : undefined;
      const hasErrorField = 'error' in data || 'error_message' in data;
      const explicitFailure =
        data.ok === false ||
        (status !== undefined && /fail|error|denied/.test(status)) ||
        hasErrorField;
      const explicitSuccess =
        !explicitFailure && ((status !== undefined && /cancel/.test(status)) || data.ok === true);
      if (explicitFailure || explicitSuccess) {
        return minifiedResult({
          cancelled: explicitSuccess,
          outcome: explicitSuccess ? 'cancelled' : 'not_cancelled',
          raw,
        });
      }
      // Anything else is NOT taken as success (fleet-audit#681): an unflagged
      // soft failure ("past cancellation window") would tell the user the
      // table is released when it is not. Settle it by re-reading the list —
      // cancelled only if the reservation that was listed is now gone.
      // `cancelled` stays a strict boolean (its contract since 1.0): an
      // unsettled outcome is `cancelled: false` + `outcome: "unknown"`, so a
      // caller reading `cancelled` alone never takes it as success.
      const unknown = (why: string) =>
        minifiedResult({
          cancelled: false,
          outcome: 'unknown',
          note:
            `Resy's response did not say whether the cancellation went through, and ${why}. ` +
            'Check resy_list_reservations before retrying.',
          raw,
        });
      let stillListed: boolean;
      try {
        stillListed = (await findReservation(client, reservation_id)) !== undefined;
      } catch {
        return unknown('re-reading your reservations to check failed');
      }
      return minifiedResult({
        cancelled: !stillListed,
        outcome: stillListed ? 'not_cancelled' : 'cancelled',
        ...(stillListed
          ? {
              note:
                "Resy's response did not confirm the cancellation and the reservation is still listed — " +
                'it has most likely NOT been cancelled (see raw).',
            }
          : {}),
        raw,
      });
    }
  );

  server.registerTool(
    'resy_update_reservation',
    {
      description:
        'Set or clear the occasion and/or the special request (the note to the restaurant) on an existing upcoming Resy ' +
        'reservation. Pass at least one of the two; an omitted field is left unchanged. The special request is replaced, ' +
        'not appended to. Runs without a confirmation step: the result carries the `previous` values, which the same ' +
        'tool can restore. The change is checked by re-reading the reservation, and `outcomes` says per field ' +
        '"updated", "not_updated" or "unknown" (check resy_list_reservations). Party size, date and time cannot be changed here.',
      _meta: UPDATE_RESERVATION_META,
      annotations: toolAnnotations({
        title: 'Set the occasion or special request on a Resy reservation',
        readOnly: false,
        destructive: false,
        openWorld: true,
      }),
      inputSchema: z.object({
        reservation_id: reservationIdArg,
        occasion: z
          .enum(['Anniversary', 'Birthday', 'Business', 'Graduation', 'none'])
          .optional()
          .describe('The occasion, or "none" to clear it. Omit to leave it unchanged.'),
        special_request: z
          .string()
          .optional()
          .describe('Free text for the restaurant, or "" to clear it. Omit to leave it unchanged.'),
      }),
    },
    async ({ reservation_id, occasion, special_request }) => {
      // One entry per field passed: the value it should read back as, and the
      // form fields that write it (the write field for special_request is
      // `description`).
      const edits: Array<{ field: EditableField; wanted: string | null; form: Record<string, string> }> = [];
      if (occasion !== undefined) {
        edits.push(
          occasion === 'none'
            ? { field: 'occasion', wanted: null, form: { occasion: '', occasion_id: '' } }
            : { field: 'occasion', wanted: occasion, form: { occasion, occasion_id: String(OCCASION_IDS[occasion]) } }
        );
      }
      if (special_request !== undefined) {
        edits.push({ field: 'special_request', wanted: special_request, form: { description: special_request } });
      }
      if (edits.length === 0) {
        throw new Error('Nothing to update: pass occasion, special_request, or both.');
      }

      const before = await findReservation(client, reservation_id);
      if (!before) throw reservationNotFound(reservation_id);
      if (before.date && before.date < upcomingBoundaryYMD()) {
        throw new Error(`This reservation is in the past (${before.date}); Resy does not allow editing it. Nothing was changed.`);
      }
      const previous = editableFields(before);

      // Separate POSTs, as the web app sends them: whether Resy accepts both
      // fields in one is unknown. Each is attempted whatever happened to the
      // other, and an error is only recorded — the client also throws on a 2xx
      // whose body is not JSON, and this endpoint's body shape is unknown, so
      // the re-read below is what decides.
      const errors: Partial<Record<EditableField, string>> = {};
      let firstError: unknown;
      for (const { field, form } of edits) {
        try {
          await client.request<unknown>(
            'POST',
            '/2/reservation/special_request',
            new URLSearchParams({ resy_token: before.resy_token, ...form })
          );
        } catch (err) {
          firstError ??= err;
          errors[field] = err instanceof Error ? err.message : String(err);
        }
      }
      const everyPostFailed = Object.keys(errors).length === edits.length;

      let after: FoundReservation | undefined;
      try {
        after = await findReservation(client, reservation_id);
      } catch {
        // Left undefined: every outcome is "unknown".
      }

      const current = after && editableFields(after);
      const outcomes: Partial<Record<EditableField, FieldOutcome>> = {};
      for (const { field, wanted } of edits) {
        outcomes[field] = !current
          ? 'unknown'
          : sameText(current[field], wanted)
            ? 'updated'
            : sameText(current[field], previous[field])
              ? 'not_updated'
              : 'unknown';
      }
      // Nothing got through: surface Resy's (or the auth layer's) own error.
      if (everyPostFailed && !Object.values(outcomes).includes('updated')) throw firstError;

      const shown = after ?? before;
      return minifiedResult({
        resy_token: shown.resy_token,
        reservation_id: shown.reservation_id,
        venue_name: shown.venue_name,
        date: shown.date,
        time: shown.time,
        party_size: shown.party_size,
        ...current,
        previous,
        outcomes,
        ...(Object.keys(errors).length > 0 ? { errors } : {}),
        ...(current
          ? {}
          : {
              note:
                'The reservation could not be re-read after the update, so its current values are unknown. ' +
                'Check resy_list_reservations.',
            }),
      });
    }
  );

  server.registerTool(
    'resy_book',
    {
      description:
        "Book a reservation. Composite tool: internally runs find-slots → get booking details → book. " +
        'It books ONLY the exact slot a preview showed. The first call returns a preview (the Resy account, venue, date, party size, ' +
        "the exact slot time that would be booked, its slot_type, the payment card last-4, and the slot's " +
        'cancellation_policy / payment_terms — any no-show fee or deposit) and books nothing. ' +
        'Pass desired_time (HH:MM, 24-hour) to target a specific slot. If your exact desired_time is not ' +
        'available the tool does NOT auto-book a different time — it returns the available times so you can pick, ' +
        'unless you pass allow_closest_time:true (which previews the nearest slot). Omit desired_time to preview ' +
        'the first available slot. Resy can list several slots at one time with different seating types ' +
        '(Dining Room / Bar / Patio) and different fees; pass slot_type to target one. ' +
        'To book: on a client without a confirmation prompt the preview comes back with a confirmToken bound to ' +
        'that exact slot and its terms — after the user approves, call again with the same arguments plus the ' +
        "preview's time as desired_time and the confirmToken. On a client that can prompt, call again with the " +
        "preview's time as desired_time, its slot_type and its terms_token, and the user is asked to confirm. " +
        'If that slot is gone, or its seating type or cancellation/payment terms changed since the preview, ' +
        'nothing is booked and a fresh preview is returned. ' +
        CONFIRM_FLOW +
        ' Before booking, it checks your existing reservations and refuses if you already hold one at ' +
        'this venue on this date (e.g. an earlier call that timed out but went through); pass ' +
        'allow_duplicate:true to book another anyway. ' +
        "Uses the user's default payment method unless payment_method_id is supplied (it must be one of the " +
        'saved cards from resy_list_payment_methods; the preview names the card by brand and last-4). ' +
        'To add an occasion (e.g. a birthday) or a special request, book first, then call resy_update_reservation.',
      _meta: BOOK_META,
      annotations: {
        ...toolAnnotations({ title: 'Book a Resy reservation', readOnly: false, openWorld: true }),
        destructiveHint: true,
      },
      inputSchema: z.object({
        venue_id: z.number().int().positive(),
        date: z.string().describe('YYYY-MM-DD'),
        party_size: z.number().int().positive(),
        desired_time: z
          .string()
          .regex(/^([01]?\d|2[0-3]):[0-5]\d$/, 'desired_time must be HH:MM (24h), e.g. 19:30')
          .optional()
          .describe('HH:MM (24h)'),
        allow_closest_time: z
          .boolean()
          .optional()
          .describe(
            'When true, if your exact desired_time is unavailable the preview selects the closest slot instead ' +
              'of returning the available times to pick from. It never books on its own: book with that ' +
              "slot's time as desired_time. Default false."
          ),
        slot_type: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Seating type (e.g. 'Dining Room', 'Bar', 'Patio'), matched case-insensitively. Only slots of this " +
              "type are considered. On a client that can prompt it is required to book — pass the preview's " +
              'slot_type. With a confirmToken it is optional: the token already binds the seating type.'
          ),
        terms_token: z
          .string()
          .min(1)
          .optional()
          .describe(
            "The preview's terms_token. It fingerprints the slot's seating type and cancellation/payment " +
              'terms; if they changed since the preview, the call re-previews instead of booking. Required to ' +
              'book on a client that can prompt; with a confirmToken it is optional, because the token already ' +
              'binds the terms (a change is refused as DRAFT_CHANGED).'
          ),
        lat: z.number().optional(),
        lng: z.number().optional(),
        payment_method_id: z.number().int().positive().optional(),
        allow_duplicate: z
          .boolean()
          .optional()
          .describe(
            'When true, book even if you already hold a reservation at this venue on this date. Default ' +
              'false: the booking refuses and lists the existing reservation, so a retry after a timed-out ' +
              'booking cannot book twice.'
          ),
        confirmToken: confirmTokenParam,
      }),
    },
    async (
      {
        venue_id,
        date,
        party_size,
        desired_time,
        allow_closest_time,
        slot_type,
        terms_token,
        lat,
        lng,
        payment_method_id,
        allow_duplicate,
        confirmToken,
      },
      ctx
    ) => {
      // Slot times are always zero-padded HH:MM, but the schema accepts a
      // single-digit hour ('9:30'), which then never matched a slot exactly
      // (fleet-audit#680). Compare — and echo — the padded form.
      desired_time = desired_time === undefined ? undefined : (normalizeTime(desired_time) ?? desired_time);

      // 1. find fresh slots (via shared helper — read-only)
      const slots = await findSlotsAtVenue(client, { venue_id, date, party_size, lat, lng });
      if (slots.length === 0) {
        throw new Error(
          'No available slots for this venue/date/party size. The restaurant may be fully booked.'
        );
      }

      // 2. pick a slot — WITHOUT silently substituting a requested time.
      const availableSlots = slots.map((s) => ({ time: s.time, slot_type: s.type }));
      const selection = selectSlot(slots, desired_time, allow_closest_time === true, slot_type);
      if (!selection.chosen) {
        // The requested slot (time, and seating type when given) is not
        // available and closest was not allowed. Book nothing — in particular
        // not a same-time slot of another type — and hand back the options so
        // the caller makes the choice.
        const wanted = [desired_time, slot_type && `'${slot_type}'`].filter(Boolean).join(' ');
        return minifiedResult({
          preview: true,
          action: 'book',
          booked: false,
          note:
            `Requested slot ${wanted} is not available at this venue on ${date}. Nothing was booked. ` +
            `Re-run with a desired_time and slot_type from available_slots` +
            (desired_time ? `, or pass allow_closest_time: true to preview the nearest slot` : '') +
            ` — then book with the new preview's slot_type and terms_token.`,
          venue_id,
          date,
          party_size,
          requested_time: desired_time ?? null,
          requested_slot_type: slot_type ?? null,
          available_times: slots.map((s) => s.time),
          available_slots: availableSlots,
        });
      }
      const chosen = selection.chosen;

      // 3. resolve book_token + venue metadata (read-only)
      const details = await getBookingDetails(client, {
        config_token: chosen.config_token,
        date,
        party_size,
        slot_type_fallback: chosen.type,
      });

      // 4. resolve the payment method against the saved cards (read-only)
      const { payment, account } = await resolvePaymentMethod(client, payment_method_id);

      // 5. duplicate guard (read-only): what the user already holds here that
      //    day — most likely an earlier resy_book whose response was lost to a
      //    timeout but which Resy completed (fleet-audit#227). Read BEFORE the
      //    gate (fleet-audit#1100): a duplicate is refused before anyone is
      //    asked to approve (so no approval or confirmToken is wasted on a
      //    booking that would then be refused), and with allow_duplicate the
      //    approval shows what it is doubling up on.
      const existing = await findReservationsAtVenueOnDate(client, venue_id, date);

      // 6. book only when the call names the exact slot a preview showed.
      //    Everything above is a read; the booking POST below is the only
      //    mutation.
      //
      //    Each call re-fetches slots, so "first available" or "closest" can
      //    resolve to a DIFFERENT slot on the booking call than the one the
      //    user approved (someone takes the 17:00 table; the booking quietly
      //    takes 17:45). A booking therefore goes ahead only for the exact
      //    slot the preview showed: its `time` AND `slot_type` fed back
      //    (several seatings share a time), with a `terms_token` proving the
      //    cancellation/payment terms are the ones the user saw. Anything else
      //    — with or without a confirmToken — gets a fresh preview
      //    (fleet-audit#225, #226).
      //
      //    HOW the slot is pinned depends on the confirmation rail
      //    (fleet-audit#1103):
      //    - Elicitation (the client can prompt): the caller pins it with
      //      desired_time + slot_type + terms_token, because nothing else ties
      //      the prompted call to a preview the model has actually read.
      //    - Token (the client cannot be prompted): the confirmToken is bound to
      //      the exact slot — time, slot_type and terms_token are all in its
      //      payload — so any drift is refused as DRAFT_CHANGED. The preview IS
      //      phase 1 (it carries the token) and confirming needs only the
      //      preview's time as desired_time plus the confirmToken: two values,
      //      not four. A stale slot_type/terms_token passed anyway is not
      //      ignored — it lands in the gate and comes back DRAFT_CHANGED.
      const termsToken = bookingTermsToken(details.slot_type, details.cancellation, details.payment);
      const termsChanged = terms_token !== undefined && terms_token !== termsToken;
      const exactTime = desired_time !== undefined && !selection.isClosest;
      const slotPreview = {
        preview: true,
        action: 'book',
        booked: false,
        ...(account ? { account } : {}),
        venue_name: details.venue_name,
        venue_url: details.venue_url,
        date,
        time: chosen.time,
        requested_time: desired_time ?? null,
        is_closest_match: selection.isClosest,
        available_times: slots.map((s) => s.time),
        available_slots: availableSlots,
        party_size,
        slot_type: details.slot_type,
        terms_token: termsToken,
        payment_method: payment,
        // The terms the card is committed to, straight from /3/details —
        // null means Resy stated none, not that there are none.
        cancellation_policy: details.cancellation,
        payment_terms: details.payment,
        ...(existing.length > 0 ? { existing_reservations: existing } : {}),
      };
      const payload = {
        venue_id,
        date,
        party_size,
        time: chosen.time,
        slot_type: details.slot_type,
        terms_token: termsToken,
        payment_method_id: payment.id,
        allow_duplicate: allow_duplicate === true,
      };
      const confirmStep = `call again with desired_time: "${chosen.time}" and the confirmToken (keep the other arguments)`;
      const gateOptions = confirmationFromEnv({
        action: 'resy.book',
        message: 'Review and confirm this booking:',
        details: {
          ...(account ? { account } : {}),
          venue_name: details.venue_name,
          date,
          time: chosen.time,
          party_size,
          slot_type: details.slot_type,
          payment_method: slotPreview.payment_method,
          cancellation_policy: details.cancellation,
          payment_terms: details.payment,
          ...(existing.length > 0 ? { existing_reservations: existing } : {}),
        },
        tool: 'resy_book',
        // Single-account server, as resy_cancel's confirmWrite says: the
        // /2/user label above is informational and may be missing, so it is
        // not bound (a flaky read would otherwise flip the binding).
        account: undefined,
        // The arguments that stay the same across the two phases ("call again
        // with the same arguments plus desired_time and the confirmToken").
        // desired_time / allow_closest_time / slot_type / terms_token differ
        // between preview and confirm by design; the slot they resolve to is
        // bound through `payload` instead.
        args: Object.fromEntries(
          Object.entries({ venue_id, date, party_size, lat, lng, payment_method_id, allow_duplicate }).filter(
            ([, v]) => v !== undefined
          )
        ),
        confirmToken,
        // Bind an accepted PROMPT to the same payload the token binds
        // (fleet-audit#1104): the default card, slot and terms are re-read on
        // the retry that carries the acceptance, and anything that moved is
        // asked again rather than booked. Passed as `binding` rather than
        // `args` so the token-rail payload — a wire contract for approvals in
        // flight — is unchanged.
        binding: { key: confirmKeyFromEnv(), args: payload, ttlSeconds: confirmTtlFromEnv() },
        instruction:
          'Show this preview to the user verbatim and proceed only after they explicitly approve in chat. ' +
          `Then ${confirmStep}.`,
        subject: () => ({
          target: String(venue_id),
          // What the booking commits to. The book_token itself is minted
          // fresh by every /3/details read, so the slot it resolves to is
          // bound instead. This shape is a wire contract: a token issued
          // before a deploy must still verify after it.
          payload,
          preview: {
            ...slotPreview,
            note:
              (termsChanged
                ? `This slot's seating type or cancellation/payment terms changed since your earlier preview — ` +
                  `review the terms below. `
                : '') +
              `Nothing was booked yet — this is the exact slot that will be booked once confirmed. ` +
              `To book it after the user approves, ${confirmStep}.` +
              (selection.isClosest
                ? ` NOTE: your requested time ${desired_time} was unavailable, so the CLOSEST slot (${chosen.time}) was selected.`
                : '') +
              cancellationFeeNote(details.cancellation),
          },
        }),
      });
      const tokenRail = confirmsByToken(ctx, gateOptions);
      if (existing.length > 0 && allow_duplicate !== true) {
        return minifiedResult({
          preview: true,
          action: 'book',
          booked: false,
          note:
            `NOT BOOKED — you already have ${existing.length === 1 ? 'a reservation' : `${existing.length} reservations`} ` +
            `at ${details.venue_name} on ${date} (see existing_reservations). If an earlier resy_book call ` +
            `failed or timed out, it most likely went through. To book another table anyway, call again with ` +
            `allow_duplicate: true, desired_time: "${chosen.time}"` +
            (tokenRail
              ? ''
              : `, slot_type: "${details.slot_type}" and terms_token: "${termsToken}"`) +
            ` (without a confirmToken); the second table is then confirmed with you, showing this one.`,
          venue_name: details.venue_name,
          date,
          time: chosen.time,
          party_size,
          slot_type: details.slot_type,
          terms_token: termsToken,
          existing_reservations: existing,
        });
      }
      const slotPinned = tokenRail
        ? confirmToken === undefined || exactTime
        : exactTime &&
          slot_type !== undefined &&
          sameSlotType(details.slot_type, slot_type) &&
          terms_token !== undefined &&
          !termsChanged;
      if (!slotPinned) {
        if (tokenRail) {
          // A confirmToken arrived without the exact time it approved (none,
          // or a closest-time substitution). The token is not spent: retry
          // with desired_time; a slot other than the approved one is then
          // DRAFT_CHANGED.
          return minifiedResult({
            ...slotPreview,
            note:
              `NOT BOOKED — a booking goes ahead only for the exact slot a preview showed, so the slot booked is ` +
              `always the one you approved. To book this slot, ${confirmStep}.` +
              (selection.isClosest
                ? ` NOTE: your requested time ${desired_time} was unavailable, so the CLOSEST slot (${chosen.time}) was selected.`
                : '') +
              cancellationFeeNote(details.cancellation),
          });
        }
        return minifiedResult({
          ...slotPreview,
          note:
            (termsChanged
              ? `NOT BOOKED — this slot's seating type or cancellation/payment terms changed since your ` +
                `preview. Review the terms below before booking. `
              : confirmToken !== undefined
                ? `NOT BOOKED — a booking goes ahead only for the exact slot a preview showed (desired_time, ` +
                  `slot_type and terms_token), so the slot booked is always the one you approved. `
                : `Nothing was booked — this is a preview. `) +
            `To book this slot, call again with desired_time: "${chosen.time}", ` +
            `slot_type: "${details.slot_type}" and terms_token: "${termsToken}"; the booking is then ` +
            `confirmed with you before anything is booked.` +
            (selection.isClosest
              ? ` NOTE: your requested time ${desired_time} was unavailable, so the CLOSEST slot (${chosen.time}) was selected.`
              : '') +
            cancellationFeeNote(details.cancellation),
        });
      }

      const gate = await requireConfirmationWithFallback(ctx, gateOptions);
      if (gate) return gate;

      // 7. book (the only mutating call)
      const bookBody = new URLSearchParams({
        book_token: details.book_token,
        struct_payment_method: JSON.stringify({ id: payment.id }),
        source_id: 'resy.com-venue-details',
      });
      const booked = await client.request<{
        resy_token?: string;
        reservation_id?: number;
        time_slot?: string;
        num_seats?: number;
      }>('POST', '/3/book', bookBody);

      return minifiedResult({
        resy_token: booked.resy_token,
        reservation_id: booked.reservation_id,
        venue_name: details.venue_name,
        venue_url: details.venue_url,
        date,
        time: trimSeconds(booked.time_slot) || chosen.time,
        party_size: booked.num_seats ?? party_size,
        type: details.slot_type,
      });
    }
  );
}
