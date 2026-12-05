// Suite-wide guard: no test may touch the developer's real token cache.
//
// `createTokenCache` resolves its path from MCP_DATA_DIR/HOME, so any test with
// RESY_EMAIL + RESY_PASSWORD set — or any that exercises the fetchproxy path —
// would read and write ~/.resy-mcp/token.json. That makes the suite
// non-hermetic, order-dependent, and able to leave a real file behind.
//
// Belt and braces (mcp-utils' test kit):
//   1. The cache is OFF by default, so the ordinary suite never constructs one,
//      and every cache path is pinned into a temp dir anyway, so a test that
//      turns the cache ON to exercise it still cannot reach $HOME. The api-key
//      file is pinned too: a key captured by one test was once read back by
//      another and broke client.test.ts's exact Authorization assertion.
//   2. A tripwire that asserts the OUTCOME: both guards above work through
//      process.env, and a client handed an INJECTED env bypasses them and falls
//      back to os.homedir(). A ~/.resy-mcp the suite created is removed and
//      fails the run; one that pre-existed (`npm run smoke` writes it) is never
//      deleted, and fails the run only if a test wrote through it.
import { isolateStateDir, installHomeLeakGuard } from '@chrischall/mcp-utils/test';

const { realHome } = isolateStateDir({
  prefix: 'resy-test-cache-',
  env: {
    RESY_TOKEN_CACHE: 'false',
    RESY_TOKEN_FILE: (dir) => `${dir}/token.json`,
    RESY_API_KEY_FILE: (dir) => `${dir}/api-key.json`,
  },
});

installHomeLeakGuard({ home: realHome, stateDirs: ['.resy-mcp'], removeCreated: true });
