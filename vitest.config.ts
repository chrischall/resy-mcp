import { defineFleetConfig } from '@chrischall/mcp-utils/test/vitest';

export default defineFleetConfig({
  // Pins every cache path into a temp dir and trips on any write to the
  // developer's real ~/.resy-mcp — see tests/_setup.ts.
  setupFiles: ['./tests/_setup.ts'],
  test: {
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      // Match the fleet's measured set so these numbers mean the same thing as
      // a sibling repo's: source only, minus the stdio entrypoint.
      include: ['src/**/*.ts'],
      exclude: ['src/index.ts'],
      // A RATCHET, not the fleet's 100% (so not `coverage100`). Set just under
      // the measured numbers so ordinary noise does not fail a build, and RAISE
      // THEM when coverage improves — the branch figure is low because several
      // tool handlers (notify.ts, reservations.ts, venues.ts, favorites.ts)
      // have untested paths, which is a piece of work in its own right.
      thresholds: { statements: 97, branches: 78, functions: 98, lines: 98 },
    },
  },
});
