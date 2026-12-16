import { describe, it, expect, beforeAll } from 'vitest';
import { annotationProblems, type ListedTool } from '@chrischall/mcp-utils/test';
import { servedTools } from './served.js';

/**
 * Fleet annotation rules (mcp-utils' test kit) over the SERVED tool list, so a
 * new tool cannot ship unclassified: an explicit boolean readOnlyHint and
 * openWorldHint everywhere (each tool calls api.resy.com), an explicit
 * destructiveHint on every write, and no read that claims to be destructive.
 *
 * `destructiveHint` DEFAULTS TO TRUE whenever readOnlyHint is false, so a write
 * that forgets to declare it is published as destructive and nothing fails —
 * each write must CHOOSE, by the inverse test: `false` only when a later call
 * in this tool set restores the prior state.
 */
let served: ListedTool[];

beforeAll(async () => {
  served = await servedTools();
});

describe('tool annotations', () => {
  it('meets the fleet annotation rules', () => {
    expect(annotationProblems(served)).toEqual([]);
  });

  it('marks every tool open-world (each one calls api.resy.com)', () => {
    const notOpen = served.filter((t) => t.annotations?.openWorldHint !== true).map((t) => t.name);
    expect(notOpen).toEqual([]);
  });

  it('holds the destructive set to the writes with no inverse', () => {
    // resy_book spends a slot and can charge the card (no-show fee / deposit),
    // and resy_cancel gives the table up — neither has an inverse here.
    // Favorites add/remove and notify add/remove are each other's inverses;
    // resy_update_reservation restores the `previous` values it returns.
    const destructive = served
      .filter((t) => t.annotations?.readOnlyHint === false && t.annotations?.destructiveHint !== false)
      .map((t) => t.name)
      .sort();
    expect(destructive).toEqual(['resy_book', 'resy_cancel']);
  });
});
