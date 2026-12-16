import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileStatePersistence, type BearerTokens } from '@chrischall/mcp-utils/session';
import { fakeResponse } from './fake-response.js';

process.env.RESY_EMAIL = 'test@example.com';
process.env.RESY_PASSWORD = 'pw';
// Default: no token override, fetchproxy enabled. Individual tests override.
delete process.env.RESY_AUTH_TOKEN;
delete process.env.RESY_DISABLE_FETCHPROXY;

// Mock the fetchproxy bootstrap so client tests never hit the real bridge.
// Individual tests override mintTokenViaFetchproxy via mockResolvedValueOnce /
// mockRejectedValueOnce.
const mintTokenViaFetchproxy = vi.fn();
vi.mock('../src/auth-fetchproxy.js', () => ({
  mintTokenViaFetchproxy,
}));

const { ResyClient } = await import('../src/client.js');

describe('ResyClient', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
    mintTokenViaFetchproxy.mockReset();
    // Per-test default: RESY_EMAIL + RESY_PASSWORD path is active.
    process.env.RESY_EMAIL = 'test@example.com';
    process.env.RESY_PASSWORD = 'pw';
    delete process.env.RESY_AUTH_TOKEN;
    delete process.env.RESY_DISABLE_FETCHPROXY;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /**
   * THE HEALTHCHECK'S LABEL MUST MATCH THE PATH ACTUALLY TAKEN (#166).
   *
   * `describeCredential` inspects the environment rather than minting, because
   * minting is side-effecting — path 2 spends a real sign-in attempt and path 3
   * opens the bridge — and a healthcheck must not spend either just to say what
   * is configured. The cost of that choice is a SECOND implementation of
   * `mintToken`'s ordering, and its comment promises they stay in step:
   *
   *   "Mirrors `mintToken`'s path order exactly; if that order changes, this
   *    must move with it or the healthcheck will name the wrong path."
   *
   * Nothing enforced that. It matters for #166 specifically: the remaining work
   * there is watching an unattended cold start pick the bridge, and the only
   * thing that reports which path ran is this label. A drift makes the
   * diagnostic confidently wrong — the worst kind for an issue whose whole
   * remaining step is "look at what it says".
   *
   * So each case drives BOTH: the label, and a real request whose mocks reveal
   * which path was actually taken.
   */
  describe('describeCredential names the path mintToken really takes', () => {
    async function pathTaken(): Promise<'env token (RESY_AUTH_TOKEN)' | 'password login' | 'fetchproxy' | null> {
      const login = vi.fn();
      (globalThis.fetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
        if (String(url).includes('/3/auth/password')) {
          login();
          return new Response(JSON.stringify({ token: 'pw-token' }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      });
      mintTokenViaFetchproxy.mockResolvedValue('bridge-token');
      const client = new ResyClient();
      try {
        await client.request('GET', '/2/user');
      } catch {
        return null;
      }
      if (login.mock.calls.length > 0) return 'password login';
      if (mintTokenViaFetchproxy.mock.calls.length > 0) return 'fetchproxy';
      return 'env token (RESY_AUTH_TOKEN)';
    }

    it('token beats password beats bridge — the order the issue had to correct', async () => {
      // All three configured: the token wins, which is why removing it is the
      // LAST step of the switchover and not the first.
      process.env.RESY_AUTH_TOKEN = 'tk';
      expect(new ResyClient().describeCredential().source).toBe('env token (RESY_AUTH_TOKEN)');
      expect(await pathTaken()).toBe('env token (RESY_AUTH_TOKEN)');
    });

    it('password sits BETWEEN the token and the bridge, which is the correction #166 records', async () => {
      // Dropping only the token leaves the password path in front of the
      // bridge — the thing that made "drop RESY_AUTH_TOKEN last" incomplete.
      delete process.env.RESY_AUTH_TOKEN;
      expect(new ResyClient().describeCredential().source).toBe('password login');
      expect(await pathTaken()).toBe('password login');
    });

    it('the bridge runs only once both are gone', async () => {
      delete process.env.RESY_AUTH_TOKEN;
      delete process.env.RESY_EMAIL;
      delete process.env.RESY_PASSWORD;
      expect(new ResyClient().describeCredential().source).toBe('fetchproxy');
      expect(await pathTaken()).toBe('fetchproxy');
    });

    it('reports nothing configured when the bridge is opted out of too', async () => {
      delete process.env.RESY_AUTH_TOKEN;
      delete process.env.RESY_EMAIL;
      delete process.env.RESY_PASSWORD;
      process.env.RESY_DISABLE_FETCHPROXY = '1';
      expect(new ResyClient().describeCredential().source).toBeNull();
      // And the mint agrees: no path at all, rather than a silent one.
      expect(await pathTaken()).toBeNull();
    });
  });

  it('logs in on first request then uses the token', async () => {
    const mockFetch = vi.fn()
      // login response
      .mockResolvedValueOnce(fakeResponse({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 'auth-xyz' }),
      }))
      // actual request
      .mockResolvedValueOnce(fakeResponse({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ first_name: 'Chris' }),
      }));
    vi.stubGlobal('fetch', mockFetch);

    const client = new ResyClient();
    const data = await client.request('GET', '/2/user');

    expect(data).toEqual({ first_name: 'Chris' });
    expect(mockFetch).toHaveBeenCalledTimes(2);

    const [loginUrl, loginInit] = mockFetch.mock.calls[0];
    expect(loginUrl).toBe('https://api.resy.com/3/auth/password');
    expect(loginInit.method).toBe('POST');
    expect(loginInit.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(loginInit.body).toContain('email=test%40example.com');
    expect(loginInit.body).toContain('password=pw');

    const [reqUrl, reqInit] = mockFetch.mock.calls[1];
    expect(reqUrl).toBe('https://api.resy.com/2/user');
    expect(reqInit.headers.Authorization).toBe(
      'ResyAPI api_key="VbWk7s3L4KiK5fzlO7JD3Q5EYolJI7n5"'
    );
    expect(reqInit.headers['x-resy-auth-token']).toBe('auth-xyz');
    expect(reqInit.headers['x-resy-universal-auth']).toBe('auth-xyz');
    expect(reqInit.headers.Origin).toBe('https://resy.com');
    expect(reqInit.headers.Referer).toBe('https://resy.com/');
  });

  it('caches the token across calls (only logs in once)', async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 'auth-xyz' }),
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ ok: 1 }),
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ ok: 2 }),
      }));
    vi.stubGlobal('fetch', mockFetch);

    const client = new ResyClient();
    await client.request('GET', '/a');
    await client.request('GET', '/b');

    // login + 2 requests = 3 calls
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('falls through to fetchproxy when no email is set', async () => {
    process.env.RESY_EMAIL = '';
    mintTokenViaFetchproxy.mockResolvedValueOnce('fp-tk');

    const mockFetch = vi.fn().mockResolvedValueOnce(fakeResponse({
      ok: true, status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ ok: 1 }),
    }));
    vi.stubGlobal('fetch', mockFetch);

    const client = new ResyClient();
    const data = await client.request('GET', '/x');

    expect(data).toEqual({ ok: 1 });
    expect(mintTokenViaFetchproxy).toHaveBeenCalledTimes(1);
    // No /3/auth/password call — fetchproxy handled it
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [, init] = mockFetch.mock.calls[0];
    expect(init.headers['x-resy-auth-token']).toBe('fp-tk');
    expect(init.headers['x-resy-universal-auth']).toBe('fp-tk');
  });

  it('redacts a token echoed in a login-failure body', async () => {
    // /3/auth/password failure bodies are untrusted upstream text — an echoing
    // upstream/proxy could reflect credentials or tokens. They must be
    // redacted before reaching the thrown (tool-result-visible) message.
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJjaHJpcyJ9.c2lnbmF0dXJlLXNlZ21lbnQ';
    const mockFetch = vi.fn().mockResolvedValueOnce(fakeResponse({
      ok: false,
      status: 419,
      statusText: 'Auth Expired',
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ error: `bad credentials, token ${jwt}` }),
    }));
    vi.stubGlobal('fetch', mockFetch);

    const client = new ResyClient();
    const err = await client.request('GET', '/x').then(
      () => {
        throw new Error('expected rejection');
      },
      (e: unknown) => e as Error
    );
    expect(err.message).toContain('Resy login failed: 419');
    expect(err.message).not.toContain(jwt);
    expect(err.message).toContain('[REDACTED]');
  });

  it('redacts a token echoed in a login response missing a token field', async () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJjaHJpcyJ9.c2lnbmF0dXJlLXNlZ21lbnQ';
    const mockFetch = vi.fn().mockResolvedValueOnce(fakeResponse({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ weird: `Bearer ${jwt}` }),
    }));
    vi.stubGlobal('fetch', mockFetch);

    const client = new ResyClient();
    const err = await client.request('GET', '/x').then(
      () => {
        throw new Error('expected rejection');
      },
      (e: unknown) => e as Error
    );
    expect(err.message).toContain('Resy login response did not contain a token');
    expect(err.message).not.toContain(jwt);
    expect(err.message).toContain('[REDACTED]');
  });

  it.each(['true', 'yes', 'on', 'TRUE'])(
    'RESY_DISABLE_FETCHPROXY=%s disables the fetchproxy fallback',
    async (value) => {
      process.env.RESY_EMAIL = '';
      process.env.RESY_PASSWORD = '';
      process.env.RESY_DISABLE_FETCHPROXY = value;

      const client = new ResyClient();
      await expect(client.request('GET', '/x')).rejects.toThrow(
        /set RESY_EMAIL.*RESY_PASSWORD.*RESY_AUTH_TOKEN.*ContextMint Bridge/
      );
      expect(mintTokenViaFetchproxy).not.toHaveBeenCalled();
    }
  );

  it('throws guidance error when no email/password and fetchproxy is disabled', async () => {
    process.env.RESY_EMAIL = '';
    process.env.RESY_PASSWORD = '';
    process.env.RESY_DISABLE_FETCHPROXY = '1';

    const client = new ResyClient();
    await expect(client.request('GET', '/x')).rejects.toThrow(
      /set RESY_EMAIL.*RESY_PASSWORD.*RESY_AUTH_TOKEN.*ContextMint Bridge/
    );
    expect(mintTokenViaFetchproxy).not.toHaveBeenCalled();
  });

  it('throws guidance error when fetchproxy fallback itself fails', async () => {
    process.env.RESY_EMAIL = '';
    process.env.RESY_PASSWORD = '';
    mintTokenViaFetchproxy.mockRejectedValueOnce(new Error('no signed-in tab'));

    const client = new ResyClient();
    await expect(client.request('GET', '/x')).rejects.toThrow(
      /fetchproxy fallback failed.*no signed-in tab.*RESY_EMAIL.*RESY_AUTH_TOKEN.*ContextMint Bridge/s
    );
  });

  it('re-logs in and retries once on 401', async () => {
    const mockFetch = vi.fn()
      // first login
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 'token-old' }),
      }))
      // first request → 401
      .mockResolvedValueOnce(fakeResponse({
        ok: false, status: 401, statusText: 'Unauthorized',
        headers: new Headers(),
        text: async () => 'unauthorized',
      }))
      // second login
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 'token-new' }),
      }))
      // retry succeeds
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ ok: true }),
      }));
    vi.stubGlobal('fetch', mockFetch);

    const client = new ResyClient();
    const data = await client.request('GET', '/2/user');

    expect(data).toEqual({ ok: true });
    expect(mockFetch).toHaveBeenCalledTimes(4);
    // retry used the new token
    const [, retryInit] = mockFetch.mock.calls[3];
    expect(retryInit.headers['x-resy-auth-token']).toBe('token-new');
  });

  it('throws session-rejected if second attempt also 401', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 't' }),
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: false, status: 401, statusText: 'Unauthorized',
        headers: new Headers(),
        text: async () => 'no',
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 't2' }),
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: false, status: 401, statusText: 'Unauthorized',
        headers: new Headers(),
        text: async () => 'still no',
      }))
    );

    const client = new ResyClient();
    await expect(client.request('GET', '/x')).rejects.toThrow(
      /session rejected.*RESY_EMAIL.*RESY_PASSWORD/
    );
  });

  // fleet-audit#682: the rejection always blamed RESY_EMAIL / RESY_PASSWORD,
  // even when the token came from RESY_AUTH_TOKEN or the browser bridge.
  describe('the session-rejected error names the credential actually in use', () => {
    const unauthorized = () =>
      Promise.resolve(fakeResponse({
        ok: false, status: 401, statusText: 'Unauthorized',
        headers: new Headers(),
        text: async () => 'no',
      }));

    it('RESY_AUTH_TOKEN', async () => {
      process.env.RESY_AUTH_TOKEN = 'direct-tk';
      vi.stubGlobal('fetch', vi.fn().mockImplementation(unauthorized));
      const err = await new ResyClient().request('GET', '/x').catch((e: Error) => e);
      expect((err as Error).message).toMatch(/session rejected.*RESY_AUTH_TOKEN/);
      expect((err as Error).message).not.toMatch(/RESY_PASSWORD/);
    });

    it('fetchproxy', async () => {
      process.env.RESY_EMAIL = '';
      process.env.RESY_PASSWORD = '';
      mintTokenViaFetchproxy.mockResolvedValue('fp-tk');
      vi.stubGlobal('fetch', vi.fn().mockImplementation(unauthorized));
      const err = await new ResyClient().request('GET', '/x').catch((e: Error) => e);
      expect((err as Error).message).toMatch(/session rejected.*sign in to resy\.com/i);
      expect((err as Error).message).not.toMatch(/RESY_PASSWORD/);
    });
  });

  // fleet-audit#682: a WAF/HTML interstitial served with a 200 surfaced as a
  // bare "Unexpected token <" SyntaxError naming no endpoint.
  it('names the call when a 2xx body is not JSON', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 't' }),
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200, statusText: 'OK',
        headers: new Headers({ 'content-type': 'text/html' }),
        text: async () => '<html><body>Please wait…</body></html>',
      })));
    await expect(new ResyClient().request('GET', '/2/user')).rejects.toThrow(
      /non-JSON response from GET \/2\/user/
    );
  });

  // fleet-audit#682: the 429 retry bypassed TokenManager, so a token that
  // expired during the backoff failed outright instead of re-minting.
  it('re-mints when the request after a 429 backoff comes back 401', async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 't1' }),
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: false, status: 429, statusText: 'Too Many Requests',
        headers: new Headers(),
        text: async () => 'slow down',
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: false, status: 401, statusText: 'Unauthorized',
        headers: new Headers(),
        text: async () => 'unauthorized',
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 't2' }),
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ ok: true }),
      }));
    vi.stubGlobal('fetch', mockFetch);
    vi.useFakeTimers();

    const promise = new ResyClient().request('GET', '/x');
    await vi.advanceTimersByTimeAsync(2000);
    await expect(promise).resolves.toEqual({ ok: true });
    expect(mockFetch).toHaveBeenCalledTimes(5);
    expect(mockFetch.mock.calls[4][1].headers['x-resy-auth-token']).toBe('t2');
  });

  it('treats 419 the same as 401', async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 't' }),
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: false, status: 419, statusText: 'Authentication Timeout',
        headers: new Headers(),
        text: async () => 'session expired',
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 't2' }),
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ ok: 1 }),
      }));
    vi.stubGlobal('fetch', mockFetch);

    const client = new ResyClient();
    const data = await client.request('GET', '/x');
    expect(data).toEqual({ ok: 1 });
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('retries once on 429 after 2s', async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 't' }),
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: false, status: 429, statusText: 'Too Many Requests',
        headers: new Headers(),
        text: async () => 'slow down',
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ ok: true }),
      }));
    vi.stubGlobal('fetch', mockFetch);
    vi.useFakeTimers();

    const client = new ResyClient();
    const promise = client.request('GET', '/x');
    await vi.advanceTimersByTimeAsync(2000);
    const data = await promise;

    expect(data).toEqual({ ok: true });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  /** Token mint, then a 429 carrying `retryAfter`, then a 200. */
  function throttledOnce(retryAfter: string | null) {
    return vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 't' }),
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: false, status: 429, statusText: 'Too Many Requests',
        headers: new Headers(retryAfter === null ? {} : { 'retry-after': retryAfter }),
        text: async () => 'slow down',
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ ok: true }),
      }));
  }

  // fleet-audit #1102: the 429 retry used to sleep a fixed 2s whatever Resy asked.
  it('honours a 429 Retry-After (waits 5s, not the 2s default)', async () => {
    const mockFetch = throttledOnce('5');
    vi.stubGlobal('fetch', mockFetch);
    vi.useFakeTimers();

    const client = new ResyClient();
    const promise = client.request('GET', '/x');
    await vi.advanceTimersByTimeAsync(4999);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toEqual({ ok: true });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('caps a huge 429 Retry-After at 30s so one throttle cannot pin a tool call', async () => {
    const mockFetch = throttledOnce('3600');
    vi.stubGlobal('fetch', mockFetch);
    vi.useFakeTimers();

    const client = new ResyClient();
    const promise = client.request('GET', '/x');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toEqual({ ok: true });
  });

  it('falls back to 2s for an unparseable (HTTP-date) Retry-After', async () => {
    const mockFetch = throttledOnce('Wed, 21 Oct 2026 07:28:00 GMT');
    vi.stubGlobal('fetch', mockFetch);
    vi.useFakeTimers();

    const client = new ResyClient();
    const promise = client.request('GET', '/x');
    await vi.advanceTimersByTimeAsync(1999);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toEqual({ ok: true });
  });

  it('throws rate-limit error if 429 persists', async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 't' }),
      }))
      .mockImplementation(async () => fakeResponse({
        ok: false, status: 429, statusText: 'Too Many Requests',
        headers: new Headers(),
        text: async () => 'slow down',
      }));
    vi.stubGlobal('fetch', mockFetch);
    vi.useFakeTimers();

    const client = new ResyClient();
    const promise = client.request('GET', '/x');
    // Attach the rejection handler BEFORE advancing timers so the rejection
    // is never observed as "unhandled" by Node/vitest.
    const assertion = expect(promise).rejects.toThrow(/rate limited by Resy/i);
    await vi.advanceTimersByTimeAsync(2000);
    await assertion;
  });

  it('treats 500 with auth-like body as auth failure', async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 't' }),
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: false, status: 500, statusText: 'Server Error',
        headers: new Headers(),
        text: async () => 'invalid auth token',
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 't2' }),
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ ok: 1 }),
      }));
    vi.stubGlobal('fetch', mockFetch);

    const client = new ResyClient();
    const data = await client.request('GET', '/x');
    expect(data).toEqual({ ok: 1 });
  });

  // fleet-audit#1099: a 500 on a write is ambiguous — Resy may have created
  // the reservation before failing — so an auth-shaped 500 on POST /3/book must
  // not be replayed (that re-sends the booking past the duplicate guard). It
  // surfaces as an UNKNOWN outcome, like a timed-out write.
  it('does NOT replay a write on an auth-shaped 500; reports its outcome as UNKNOWN', async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 't' }),
      }))
      .mockImplementation(async () => fakeResponse({
        ok: false, status: 500, statusText: 'Server Error',
        headers: new Headers(),
        text: async () => 'invalid auth token',
      }));
    vi.stubGlobal('fetch', mockFetch);

    const client = new ResyClient();
    await expect(
      client.request('POST', '/3/book', new URLSearchParams({ book_token: 'BK' }))
    ).rejects.toThrow(/500.*POST \/3\/book.*UNKNOWN.*resy_list_reservations/s);
    expect(mockFetch).toHaveBeenCalledTimes(2); // login + the one POST — no re-login, no replay
  });

  it('still replays a write refused with a 419 (the request was not processed)', async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 't' }),
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: false, status: 419, statusText: 'Authentication Timeout',
        headers: new Headers(),
        text: async () => 'session expired',
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 't2' }),
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ resy_token: 'rr://x' }),
      }));
    vi.stubGlobal('fetch', mockFetch);
    const data = await new ResyClient().request('POST', '/3/book', new URLSearchParams({ book_token: 'BK' }));
    expect(data).toEqual({ resy_token: 'rr://x' });
  });

  it('does NOT treat 500 with non-auth "token" phrase as auth failure', async () => {
    // Regression guard: "book_token expired" contains "token" but is a
    // different failure mode (stale booking token), not an auth failure.
    // Must surface as a generic 500 error, not trigger a re-login.
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 't' }),
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: false, status: 500, statusText: 'Server Error',
        headers: new Headers(),
        text: async () => 'book_token expired',
      }));
    vi.stubGlobal('fetch', mockFetch);

    const client = new ResyClient();
    await expect(client.request('GET', '/3/book')).rejects.toThrow(
      /Resy API error: 500 Server Error for GET \/3\/book/
    );
    expect(mockFetch).toHaveBeenCalledTimes(2); // login + request, no second login
  });

  it('throws on 404 with status info', async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ token: 't' }),
      }))
      .mockResolvedValueOnce(fakeResponse({
        ok: false, status: 404, statusText: 'Not Found',
        headers: new Headers(),
        text: async () => 'missing',
      }));
    vi.stubGlobal('fetch', mockFetch);

    const client = new ResyClient();
    await expect(client.request('GET', '/3/venue?id=999')).rejects.toThrow(
      /Resy API error: 404 Not Found for GET \/3\/venue\?id=999/
    );
  });

  // --- Auth path selection (new) -------------------------------------------

  describe('auth path selection', () => {
    it('uses RESY_AUTH_TOKEN verbatim and skips login + fetchproxy', async () => {
      process.env.RESY_AUTH_TOKEN = 'direct-tk';
      // No email/password fall-through
      process.env.RESY_EMAIL = '';
      process.env.RESY_PASSWORD = '';

      const mockFetch = vi.fn().mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ ok: 1 }),
      }));
      vi.stubGlobal('fetch', mockFetch);

      const client = new ResyClient();
      const data = await client.request('GET', '/x');
      expect(data).toEqual({ ok: 1 });

      // No login network call, no fetchproxy call
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mintTokenViaFetchproxy).not.toHaveBeenCalled();

      const [, init] = mockFetch.mock.calls[0];
      expect(init.headers['x-resy-auth-token']).toBe('direct-tk');
      expect(init.headers['x-resy-universal-auth']).toBe('direct-tk');
    });

    it('prefers RESY_AUTH_TOKEN even when email+password are set', async () => {
      process.env.RESY_AUTH_TOKEN = 'direct-tk';
      // Email & password remain set, but the override wins
      const mockFetch = vi.fn().mockResolvedValueOnce(fakeResponse({
        ok: true, status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ ok: 1 }),
      }));
      vi.stubGlobal('fetch', mockFetch);

      const client = new ResyClient();
      await client.request('GET', '/x');
      expect(mockFetch).toHaveBeenCalledTimes(1); // no login call
    });

    it('RESY_DISABLE_FETCHPROXY=1 skips the fetchproxy fallback', async () => {
      process.env.RESY_EMAIL = '';
      process.env.RESY_PASSWORD = '';
      process.env.RESY_DISABLE_FETCHPROXY = '1';

      const client = new ResyClient();
      await expect(client.request('GET', '/x')).rejects.toThrow(
        /set RESY_EMAIL.*RESY_AUTH_TOKEN.*ContextMint Bridge/s
      );
      expect(mintTokenViaFetchproxy).not.toHaveBeenCalled();
    });

    // fleet-audit#683: a bridge-minted token used to be cached forever, so
    // after signing out of resy.com — or into a different account — the MCP
    // kept acting on the old account until Resy itself refused the token. It
    // now lapses after a day and is lifted afresh from the browser.
    describe('a bridge-minted token is not kept forever', () => {
      const ok = () =>
        Promise.resolve(fakeResponse({
          ok: true, status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ ok: true }),
        }));

      it('re-mints through the bridge once a day has passed', async () => {
        process.env.RESY_EMAIL = '';
        process.env.RESY_PASSWORD = '';
        mintTokenViaFetchproxy.mockResolvedValueOnce('fp-old').mockResolvedValueOnce('fp-new');
        const mockFetch = vi.fn().mockImplementation(ok);
        vi.stubGlobal('fetch', mockFetch);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.UTC(2026, 9, 1, 12));

        const client = new ResyClient();
        await client.request('GET', '/x');
        vi.setSystemTime(Date.UTC(2026, 9, 1, 23));
        await client.request('GET', '/x');
        expect(mintTokenViaFetchproxy).toHaveBeenCalledTimes(1);

        vi.setSystemTime(Date.UTC(2026, 9, 2, 13));
        await client.request('GET', '/x');
        expect(mintTokenViaFetchproxy).toHaveBeenCalledTimes(2);
        expect(mockFetch.mock.calls[2][1].headers['x-resy-auth-token']).toBe('fp-new');
      });

      it('re-mints through the bridge when the cache holds a forever token from before the fix', async () => {
        process.env.RESY_EMAIL = '';
        process.env.RESY_PASSWORD = '';
        const dir = mkdtempSync(join(tmpdir(), 'resy-legacy-'));
        try {
          process.env.RESY_TOKEN_CACHE = 'true';
          process.env.RESY_TOKEN_FILE = join(dir, 'token.json');
          // Exactly what an earlier version left on disk: the plain
          // 'fetchproxy' binding and the NEVER_EXPIRES stamp.
          createFileStatePersistence<BearerTokens>({
            filePath: join(dir, 'token.json'),
            boundTo: 'fetchproxy',
            validate: (raw) => raw as BearerTokens,
          }).save({ accessToken: 'fp-stale', refreshToken: 'resy-reauth', expiresAt: Date.UTC(9999, 0, 1) });
          mintTokenViaFetchproxy.mockResolvedValueOnce('fp-fresh');
          const mockFetch = vi.fn().mockImplementation(ok);
          vi.stubGlobal('fetch', mockFetch);

          await new ResyClient().request('GET', '/x');
          expect(mintTokenViaFetchproxy).toHaveBeenCalledTimes(1);
          expect(mockFetch.mock.calls[0][1].headers['x-resy-auth-token']).toBe('fp-fresh');
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('a password-login token is still kept until Resy refuses it', async () => {
        const mockFetch = vi.fn()
          .mockResolvedValueOnce(fakeResponse({
            ok: true, status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({ token: 'pw-tk' }),
          }))
          .mockImplementation(ok);
        vi.stubGlobal('fetch', mockFetch);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.UTC(2026, 9, 1, 12));

        const client = new ResyClient();
        await client.request('GET', '/x');
        vi.setSystemTime(Date.UTC(2026, 10, 1, 12));
        await client.request('GET', '/x');
        const logins = mockFetch.mock.calls.filter((c: unknown[]) => String(c[0]).includes('/3/auth/password'));
        expect(logins).toHaveLength(1);
      });
    });

    it('refreshToken via fetchproxy on 401 retry', async () => {
      // Start without password env so the initial token comes from fetchproxy
      process.env.RESY_EMAIL = '';
      process.env.RESY_PASSWORD = '';

      mintTokenViaFetchproxy
        .mockResolvedValueOnce('fp-tk-1')
        .mockResolvedValueOnce('fp-tk-2');

      const mockFetch = vi.fn()
        // first request → 401
        .mockResolvedValueOnce(fakeResponse({
          ok: false, status: 401, statusText: 'Unauthorized',
          headers: new Headers(),
          text: async () => 'unauthorized',
        }))
        // retry succeeds with new token
        .mockResolvedValueOnce(fakeResponse({
          ok: true, status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ ok: true }),
        }));
      vi.stubGlobal('fetch', mockFetch);

      const client = new ResyClient();
      const data = await client.request('GET', '/x');
      expect(data).toEqual({ ok: true });

      // fetchproxy invoked twice (bootstrap + post-401 refresh)
      expect(mintTokenViaFetchproxy).toHaveBeenCalledTimes(2);
      // Second call used the refreshed token
      const [, retryInit] = mockFetch.mock.calls[1];
      expect(retryInit.headers['x-resy-auth-token']).toBe('fp-tk-2');
    });
  });
});

describe('ResyClient — a failed re-mint does not re-mint again', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
    mintTokenViaFetchproxy.mockReset();
    process.env.RESY_EMAIL = 'test@example.com';
    process.env.RESY_PASSWORD = 'pw';
    delete process.env.RESY_AUTH_TOKEN;
    delete process.env.RESY_DISABLE_FETCHPROXY;
  });
  afterEach(() => vi.unstubAllGlobals());

  it('surfaces the re-mint failure instead of repeating it', async () => {
    // Minting IS logging in here, so the library's re-mint-after-a-failed-
    // refresh recovery would just repeat the call that just failed against
    // Resy's auth endpoint. `isRefreshRevoked: () => false` turns it off.
    //
    // The bootstrap must SUCCEED first — a failed FIRST mint never reaches the
    // recovery path at all, so mocking that would exercise nothing. Sequence:
    // login ok, API 401 (drives withAuth's replay), re-login fails.
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'tok-1' }), { status: 200 }))
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValue(new Response('nope', { status: 401, statusText: 'Unauthorized' }));

    const client = new ResyClient();
    await expect(client.request('GET', '/2/config')).rejects.toThrow();

    const loginCalls = fetchMock.mock.calls.filter((c: unknown[]) =>
      String(c[0]).includes('/3/auth/password'),
    );
    // Two: the successful bootstrap and the one failed re-mint. A third would
    // be the recovery this deliberately disables.
    expect(loginCalls).toHaveLength(2);
  });
});

// describeCredential runs against the REAL client: its contract is that it
// mirrors mintToken's path order, and the healthcheck test stubs it out
// entirely, so nothing else exercises it.
describe('ResyClient.describeCredential', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    delete process.env.RESY_AUTH_TOKEN;
    delete process.env.RESY_EMAIL;
    delete process.env.RESY_PASSWORD;
    delete process.env.RESY_DISABLE_FETCHPROXY;
  });
  afterEach(() => {
    for (const k of ['RESY_AUTH_TOKEN', 'RESY_EMAIL', 'RESY_PASSWORD', 'RESY_DISABLE_FETCHPROXY']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('path 1 wins: a direct token override', () => {
    process.env.RESY_AUTH_TOKEN = 't';
    process.env.RESY_EMAIL = 'a@b.c';
    process.env.RESY_PASSWORD = 'pw';
    expect(new ResyClient().describeCredential()).toEqual({ source: 'env token (RESY_AUTH_TOKEN)' });
  });

  it('path 2: email + password', () => {
    process.env.RESY_EMAIL = 'a@b.c';
    process.env.RESY_PASSWORD = 'pw';
    expect(new ResyClient().describeCredential()).toEqual({ source: 'password login' });
  });

  // Half a password pair is not path 2 — mintToken requires both, so reporting
  // "password login" here would name a path that cannot run.
  it('does not claim path 2 with only half the pair', () => {
    process.env.RESY_EMAIL = 'a@b.c';
    expect(new ResyClient().describeCredential()).toEqual({ source: 'fetchproxy' });
  });

  it('path 3: fetchproxy when nothing else is set', () => {
    expect(new ResyClient().describeCredential()).toEqual({ source: 'fetchproxy' });
  });

  it('is null when fetchproxy is disabled and nothing else is configured', () => {
    process.env.RESY_DISABLE_FETCHPROXY = '1';
    expect(new ResyClient().describeCredential()).toEqual({ source: null });
  });

  it('never returns a token', () => {
    process.env.RESY_AUTH_TOKEN = 'SUPER_SECRET_RESY_TOKEN_VALUE';
    expect(JSON.stringify(new ResyClient().describeCredential())).not.toContain('SUPER_SECRET_RESY_TOKEN_VALUE');
  });
});

/**
 * fleet-audit#227: every Resy call used to be a bare fetch() — no timeout and
 * blind to the MCP caller's cancellation. A stalled POST /3/book could outlive
 * the client's tool-call timeout, the model saw a failure while the booking
 * completed server-side, and a retry booked twice.
 */
describe('ResyClient — request timeout and caller cancellation', () => {
  /** A fetch that never answers on its own — it settles only when aborted. */
  function hangingFetch() {
    return vi.fn((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        const signal = init.signal;
        if (!signal) return; // no signal → hang forever (the bug)
        if (signal.aborted) return reject(signal.reason); // as real fetch does
        signal.addEventListener('abort', () => reject(signal.reason));
      })
    );
  }

  beforeEach(() => {
    process.env.RESY_AUTH_TOKEN = 'tk';
  });
  afterEach(() => {
    delete process.env.RESY_AUTH_TOKEN;
    vi.unstubAllGlobals();
  });

  it('gives every request an AbortSignal', async () => {
    const mockFetch = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', mockFetch);
    await new ResyClient().request('GET', '/2/user');
    const [, init] = mockFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('times out a stalled read with a plain timeout error', async () => {
    vi.stubGlobal('fetch', hangingFetch());
    const err = await new ResyClient({ requestTimeoutMs: 20 })
      .request('GET', '/2/user')
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/timed out.*GET \/2\/user/);
    expect((err as Error).message).not.toMatch(/UNKNOWN/);
  });

  it('times out a stalled write and says its outcome is UNKNOWN (do not blindly retry)', async () => {
    vi.stubGlobal('fetch', hangingFetch());
    const err = await new ResyClient({ requestTimeoutMs: 20 })
      .request('POST', '/3/book', new URLSearchParams({ book_token: 'BK' }))
      .catch((e: Error) => e);
    expect((err as Error).message).toMatch(/timed out.*POST \/3\/book/);
    expect((err as Error).message).toMatch(/outcome is UNKNOWN/);
    expect((err as Error).message).toMatch(/resy_list_reservations/);
  });

  // The timer must stay armed through the BODY read, raced rather than trusted
  // to the stream: a response whose headers arrived but whose body stalls (and
  // ignores the abort) used to hold the tool call open indefinitely.
  it('times out a body that stalls after the headers arrived', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new ReadableStream({ start() {} }), { status: 200 })),
    );
    const err = await new ResyClient({ requestTimeoutMs: 20 })
      .request('GET', '/2/user')
      .catch((e: Error) => e);
    expect((err as Error).message).toMatch(/timed out.*GET \/2\/user/);
  });

  it("aborts the in-flight request when the MCP caller cancels the tool call", async () => {
    const { withCallSignal } = await import('@chrischall/mcp-utils');
    const fetchMock = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);
    const caller = new AbortController();
    const client = new ResyClient({ requestTimeoutMs: 60_000 });
    const pending = withCallSignal(caller.signal, () => client.request('POST', '/3/book', new URLSearchParams()));
    const settled = pending.catch((e: Error) => e);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled()); // in flight: Resy may have acted
    caller.abort(new Error('client went away'));
    const err = await settled;
    expect((err as Error).message).toMatch(/cancelled.*POST \/3\/book/);
    expect((err as Error).message).toMatch(/outcome is UNKNOWN/);
  });

  it('never sends a write whose tool call was already cancelled, and says nothing changed', async () => {
    const { errorKindOf, withCallSignal } = await import('@chrischall/mcp-utils');
    const fetchMock = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);
    const err = await withCallSignal(AbortSignal.abort(new Error('client went away')), () =>
      new ResyClient().request('POST', '/3/book', new URLSearchParams())
    ).catch((e: Error) => e);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(errorKindOf(err)).toBe('not_sent');
    expect((err as Error).message).not.toMatch(/UNKNOWN/);
  });
});
