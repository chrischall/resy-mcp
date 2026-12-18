import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  createTestHarness,
  expectCanonicalReadContract,
  expectMintHintContract,
  mintHintReport,
} from '@chrischall/mcp-utils/test';
import type { ResyClient } from '../src/client.js';
import { registerAll, servedTools } from './served.js';

/**
 * Context-group hints (`_meta.mint`, the mcp-host context-groups contract),
 * asserted against the SERVED tool list — what a host actually reads. The
 * contract rules come from mcp-utils' test kit; the intent table below is this
 * server's own decision.
 */

/** The tools per declared intent — this table is the assertion. */
const EXPECTED_BY_INTENT: Record<string, string[]> = {
  lookup: [
    'resy_find_slots',
    'resy_get_profile',
    'resy_get_venue',
    'resy_list_favorites',
    'resy_list_notify',
    'resy_list_payment_methods',
    'resy_search_venues',
  ],
  'whats-on': ['resy_list_reservations'],
  change: [
    'resy_add_favorite',
    'resy_add_notify',
    'resy_book',
    'resy_cancel',
    'resy_remove_favorite',
    'resy_remove_notify',
    'resy_update_reservation',
  ],
};

const request = vi.fn();
const client = { request, describeCredential: vi.fn() } as unknown as ResyClient;

async function harness() {
  return createTestHarness((server) => registerAll(server, client));
}

beforeEach(() => request.mockReset());

describe('_meta.mint on tools/list', () => {
  it('every hint meets the host contract, all in the food group', async () => {
    expectMintHintContract(await servedTools(), { prefix: 'resy', domain: 'food' });
  });

  it('declares the intent table, with the healthcheck the only unhinted tool', async () => {
    const report = mintHintReport(await servedTools(), { prefix: 'resy', domain: 'food' });
    const sorted = Object.fromEntries(
      Object.entries(report.byIntent).map(([intent, names]) => [intent, [...names].sort()]),
    );
    expect(sorted).toEqual(EXPECTED_BY_INTENT);
    expect(report.missing).toEqual([]);
    expect(report.canonical).toEqual(['resy_list_reservations']);
  });

  it('the reservations read is the canonical whats-on, with no subject (one account) and a date range', async () => {
    const t = (await servedTools()).find((x) => x.name === 'resy_list_reservations')!;
    expect(t._meta?.mint).toEqual({
      domain: 'food',
      intent: 'whats-on',
      canonical: true,
      when: { start: 'start', end: 'end' },
      aliases: ['reservation', 'reservations', 'dinner', 'restaurant', 'table', 'booking', 'eating out'],
    });
    const view = (t.inputSchema as { properties?: Record<string, { enum?: unknown[] }> }).properties?.view;
    expect(view?.enum).toEqual(['full', 'brief']);
  });

  it('records a decision for every canonical read', async () => {
    // Ranged: every reservation has a day, so "this week" is a real question.
    expectCanonicalReadContract(await servedTools(), { resy_list_reservations: 'ranged' });
  });
});

describe('resy_list_reservations view: brief', () => {
  const BRIEF = /^.+ — (\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?|no date) — .+$/;

  /** The brief answer's envelope: venue names are third-party text. */
  const envelope = (result: { content: unknown[] }) =>
    JSON.parse((result.content[0] as { text: string }).text) as {
      untrusted_content: boolean;
      note: string;
      data: string[];
    };
  const briefLines = (result: { content: unknown[] }) => envelope(result).data;

  it('answers one line per reservation, ≤ 120 chars, title — ISO date — status', async () => {
    request.mockResolvedValue({
      reservations: [
        { resy_token: 'rr://a', venue: { id: 1 }, day: '2099-12-31', time_slot: '19:30:00', num_seats: 2 },
        { resy_token: 'rr://b', venue: { id: 2 }, day: '2099-12-30', time_slot: '18:00:00', num_seats: 4 },
      ],
      venues: { '1': { name: 'Test Bistro' }, '2': { name: 'Sample Grill' } },
    });
    const h = await harness();
    const result = await h.callTool('resy_list_reservations', { view: 'brief' });
    await h.close();
    const lines = briefLines(result);
    expect(lines).toEqual([
      'Test Bistro 19:30, party of 2 — 2099-12-31T19:30 — booked',
      'Sample Grill 18:00, party of 4 — 2099-12-30T18:00 — booked',
    ]);
    for (const l of lines) {
      expect(l.length).toBeLessThanOrEqual(120);
      expect(l).toMatch(BRIEF);
    }
  });

  it('says "no date" when Resy omits the day, marks past ones, and shortens a long venue name to fit', async () => {
    request.mockResolvedValue({
      reservations: [
        { resy_token: 'rr://a', venue: { id: 1 }, num_seats: 2 },
        { resy_token: 'rr://b', venue: { id: 2 }, day: '2000-01-01', time_slot: '20:00:00', num_seats: 3 },
      ],
      venues: { '1': { name: 'X'.repeat(200) }, '2': { name: 'Old Place' } },
    });
    const h = await harness();
    const result = await h.callTool('resy_list_reservations', { view: 'brief', scope: 'all' });
    await h.close();
    const lines = briefLines(result);
    expect(lines).toHaveLength(2);
    expect(lines[0].length).toBeLessThanOrEqual(120);
    expect(lines[0]).toMatch(/…, party of 2 — no date — booked$/);
    expect(lines[1]).toBe('Old Place 20:00, party of 3 — 2000-01-01T20:00 — past');
    for (const l of lines) expect(l).toMatch(BRIEF);
  });

  it('rides inside the untrusted-data envelope, minified, note first', async () => {
    request.mockResolvedValue({
      reservations: [{ resy_token: 'rr://a', venue: { id: 1 }, day: '2099-12-31', time_slot: '19:30:00', num_seats: 2 }],
      venues: { '1': { name: 'Test Bistro' } },
    });
    const h = await harness();
    const result = await h.callTool('resy_list_reservations', { view: 'brief' });
    await h.close();
    const text = (result.content[0] as { text: string }).text;
    expect(text).not.toContain('\n');
    expect(Object.keys(JSON.parse(text))).toEqual(['untrusted_content', 'note', 'data']);
    const env = envelope(result);
    expect(env.untrusted_content).toBe(true);
    expect(env.note).toMatch(/venue/i);
    expect(env.data).toEqual(['Test Bistro 19:30, party of 2 — 2099-12-31T19:30 — booked']);
  });

  it('answers the single note line "-- none" when there are no reservations', async () => {
    request.mockResolvedValue({ reservations: [], venues: {} });
    const h = await harness();
    const result = await h.callTool('resy_list_reservations', { view: 'brief' });
    await h.close();
    expect(briefLines(result)).toEqual(['-- none']);
  });

  it('escapes a venue name that starts with "-- " or "\\" with one leading backslash, and still fits 120', async () => {
    request.mockResolvedValue({
      reservations: [
        { resy_token: 'rr://a', venue: { id: 1 }, day: '2099-12-31', time_slot: '19:30:00', num_seats: 2 },
        { resy_token: 'rr://b', venue: { id: 2 }, day: '2099-12-30', time_slot: '18:00:00', num_seats: 4 },
        { resy_token: 'rr://c', venue: { id: 3 }, day: '2099-12-29', time_slot: '18:00:00', num_seats: 4 },
      ],
      venues: { '1': { name: '-- none' }, '2': { name: '\\Slash Bar' }, '3': { name: '-- ' + 'Y'.repeat(200) } },
    });
    const h = await harness();
    const result = await h.callTool('resy_list_reservations', { view: 'brief' });
    await h.close();
    const lines = briefLines(result);
    expect(lines[0]).toBe('\\-- none 19:30, party of 2 — 2099-12-31T19:30 — booked');
    expect(lines[1]).toBe('\\\\Slash Bar 18:00, party of 4 — 2099-12-30T18:00 — booked');
    expect(lines[2].startsWith('\\-- YYY')).toBe(true);
    expect(lines[2]).toMatch(/… 18:00, party of 4 — 2099-12-29T18:00 — booked$/);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(120);
  });

  it('flattens control characters in a venue name and escapes a bare "--"', async () => {
    request.mockResolvedValue({
      reservations: [
        { resy_token: 'rr://a', venue: { id: 1 }, day: '2099-12-31', time_slot: '19:30:00', num_seats: 2 },
        { resy_token: 'rr://b', venue: { id: 2 }, day: '2099-12-30', time_slot: '18:00:00', num_seats: 4 },
      ],
      venues: { '1': { name: 'Two\nLines\tBar' }, '2': { name: '--' } },
    });
    const h = await harness();
    const result = await h.callTool('resy_list_reservations', { view: 'brief' });
    await h.close();
    expect(briefLines(result)).toEqual([
      'Two Lines Bar 19:30, party of 2 — 2099-12-31T19:30 — booked',
      '\\-- 18:00, party of 4 — 2099-12-30T18:00 — booked',
    ]);
  });

  it('keeps the full JSON answer by default', async () => {
    request.mockResolvedValue({
      reservations: [{ resy_token: 'rr://a', venue: { id: 1 }, day: '2099-12-31', time_slot: '19:30:00', num_seats: 2 }],
      venues: { '1': { name: 'Test Bistro' } },
    });
    const h = await harness();
    const result = await h.callTool('resy_list_reservations', {});
    await h.close();
    expect(JSON.parse((result.content[0] as { text: string }).text)[0].venue_name).toBe('Test Bistro');
  });
});

describe('resy_list_reservations date range', () => {
  const VENUES = { '1': { name: 'Test Bistro' } };
  const rez = (reservation_id: number, day?: string) => ({
    resy_token: `rr://${reservation_id}`,
    reservation_id,
    venue: { id: 1 },
    ...(day === undefined ? {} : { day }),
    time_slot: '19:30:00',
    num_seats: 2,
  });
  const line = (day: string, status = 'booked') => `Test Bistro 19:30, party of 2 — ${day}T19:30 — ${status}`;

  async function call(reservations: unknown[], args: Record<string, unknown>) {
    request.mockResolvedValue({ reservations, venues: VENUES });
    const h = await harness();
    const result = await h.callTool('resy_list_reservations', args);
    await h.close();
    return result;
  }
  async function data(reservations: unknown[], args: Record<string, unknown>): Promise<string[]> {
    const result = await call(reservations, { view: 'brief', ...args });
    return JSON.parse((result.content[0] as { text: string }).text).data;
  }
  async function ids(reservations: unknown[], args: Record<string, unknown>): Promise<number[]> {
    const result = await call(reservations, args);
    return JSON.parse((result.content[0] as { text: string }).text).map(
      (r: { reservation_id: number }) => r.reservation_id,
    );
  }

  const WEEK = [rez(1, '2099-06-07'), rez(2, '2099-06-08'), rez(3, '2099-06-10'), rez(4, '2099-06-14'), rez(5, '2099-06-15')];

  it('keeps both inclusive ends and drops the day either side', async () => {
    expect(await data(WEEK, { start: '2099-06-08', end: '2099-06-14' })).toEqual([
      line('2099-06-08'),
      line('2099-06-10'),
      line('2099-06-14'),
    ]);
  });

  it('answers a single day, and leaves an omitted end open', async () => {
    expect(await data(WEEK, { start: '2099-06-10', end: '2099-06-10' })).toEqual([line('2099-06-10')]);
    expect(await data(WEEK, { start: '2099-06-14' })).toEqual([line('2099-06-14'), line('2099-06-15')]);
    expect(await data(WEEK, { end: '2099-06-08' })).toEqual([line('2099-06-07'), line('2099-06-08')]);
  });

  it('says "-- none" when nothing falls in the range', async () => {
    expect(await data(WEEK, { start: '2099-07-01', end: '2099-07-31' })).toEqual(['-- none']);
  });

  it('filters the full view the same way, and asks Resy for nothing new', async () => {
    expect(await ids(WEEK, { start: '2099-06-08', end: '2099-06-14' })).toEqual([2, 3, 4]);
    expect(request.mock.calls).toEqual([['GET', '/3/user/reservations']]);
  });

  it('a range reaches past days by itself; an explicit scope still narrows it', async () => {
    const rows = [rez(1, '2000-01-01'), rez(2, '2099-06-08')];
    const range = { start: '2000-01-01', end: '2099-06-08' };
    expect(await data(rows, range)).toEqual([line('2000-01-01', 'past'), line('2099-06-08')]);
    expect(await data(rows, { ...range, scope: 'upcoming' })).toEqual([line('2099-06-08')]);
    expect(await data(rows, { ...range, scope: 'past' })).toEqual([line('2000-01-01', 'past')]);
  });

  it('counts undated reservations in one note line instead of dropping them', async () => {
    const range = { start: '2099-06-08', end: '2099-06-14' };
    expect(await data([rez(1), rez(2, '2099-06-08')], range)).toEqual([
      '-- 1 with no date, not in this range',
      line('2099-06-08'),
    ]);
    expect(await data([rez(1), rez(2)], { ...range, scope: 'upcoming' })).toEqual([
      '-- 2 with no date, not in this range',
      '-- none',
    ]);
  });

  it('keeps undated reservations in the full view, with an empty date', async () => {
    expect(await ids([rez(1), rez(2, '2099-06-08'), rez(3, '2099-06-20')], { start: '2099-06-08', end: '2099-06-14' })).toEqual([1, 2]);
  });

  it('with no dates, keeps the upcoming default, its scopes and no added note', async () => {
    const rows = [rez(1), rez(2, '2000-01-01'), rez(3, '2099-06-08')];
    expect(await data(rows, {})).toEqual([line('2099-06-08')]);
    expect(await ids(rows, {})).toEqual([3]);
    expect(await ids(rows, { scope: 'past' })).toEqual([1, 2]);
    expect(await ids(rows, { scope: 'all' })).toEqual([1, 2, 3]);
  });

  it('refuses a range that ends before it starts, and a date that is not a day', async () => {
    const reversed = await call(WEEK, { view: 'brief', start: '2099-06-14', end: '2099-06-08' });
    expect(reversed.isError).toBe(true);
    expect((reversed.content[0] as { text: string }).text).toMatch(/start.*after.*end/);
    const bad = await call(WEEK, { view: 'brief', start: 'tomorrow' });
    expect(bad.isError).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });
});
