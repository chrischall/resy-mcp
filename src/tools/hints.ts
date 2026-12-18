/**
 * `_meta.mint` hints (the mcp-host context-groups contract), built with
 * `@chrischall/mcp-utils/mint`: which canonical group a tool belongs to, what
 * kind of ask it answers, and the everyday words its name and description
 * lack. Inert data to any other client.
 *
 * One canonical read: `resy_list_reservations` answers "what's on?" (the
 * person's upcoming tables). It carries no `subject` — a Resy session is one
 * account, so there is no listable set of subjects to publish. It is RANGED:
 * `when` names its `start` / `end` arguments, two inclusive venue-local days.
 */
import { mintMeta } from '@chrischall/mcp-utils/mint';

const foodMeta = mintMeta('food');

/** A read: the profile, cards, venues, slots, favorites, notify list. */
export const LOOKUP_META = foodMeta('lookup');
/** The canonical "what's on": the person's reservations. Lowercase, ≤ 8, each ≤ 40 chars. */
export const RESERVATIONS_META = foodMeta('whats-on', {
  canonical: true,
  when: { start: 'start', end: 'end' },
  aliases: ['reservation', 'reservations', 'dinner', 'restaurant', 'table', 'booking', 'eating out'],
});
/** Booking a table. */
export const BOOK_META = foodMeta('change', { aliases: ['book a table', 'make a reservation', 'table for', 'dinner reservation'] });
/** Cancelling a reservation. */
export const CANCEL_META = foodMeta('change', { aliases: ['cancel my reservation', 'cancel dinner'] });
/** Setting the occasion or special request on a reservation already made. */
export const UPDATE_RESERVATION_META = foodMeta('change', {
  aliases: ['birthday', 'anniversary', 'special request', 'note to restaurant', 'celebrating', 'dietary note'],
});
/** Saving or unsaving a favorite venue. */
export const FAVORITE_META = foodMeta('change', { aliases: ['hit list', 'favorite restaurant'] });
/** Joining or leaving a Priority Notify waitlist. */
export const NOTIFY_META = foodMeta('change', { aliases: ['waitlist', 'notify me', 'priority notify'] });
