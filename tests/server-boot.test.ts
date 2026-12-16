import { join } from 'node:path';
import { defineServerBootSuite } from '@chrischall/mcp-utils/test';

// The built server (and the self-contained bundle, from a directory with no
// node_modules) boots with no credentials and answers tools/list: the first
// tool call, not the boot, surfaces a missing auth path.
defineServerBootSuite({
  root: join(import.meta.dirname, '..'),
  minTools: 16,
  mustInclude: ['resy_healthcheck', 'resy_list_reservations', 'resy_book', 'resy_cancel', 'resy_update_reservation'],
  blankEnv: ['RESY_EMAIL', 'RESY_PASSWORD', 'RESY_AUTH_TOKEN', 'RESY_API_KEY'],
  env: { RESY_TOKEN_CACHE: 'false', RESY_DISABLE_FETCHPROXY: '1' },
});
