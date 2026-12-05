import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { checkManifestRoster, checkPackaging, checkReleaseFiles } from '@chrischall/mcp-utils/test';
import { servedTools } from './served.js';

/**
 * Publish-time invariants that otherwise only fail once a tag exists (mcp-utils'
 * test kit): plugin.json declares `mcpServers` (never the ignored `mcp` key) at
 * a file that exists, `.mcp.json` launches the published package with npx
 * (a git-source plugin install never builds dist/), server.json's description
 * fits the registry's 100 chars, manifest.json is on the current schema, every
 * version-bearing file is registered with release-please, and manifest.json /
 * README.md name exactly the served tools.
 */
const root = join(import.meta.dirname, '..');

describe('packaging', () => {
  it('package.json, plugin.json, .mcp.json, server.json and manifest.json are publishable', () => {
    expect(checkPackaging({ root })).toEqual([]);
  });

  it('every version-bearing file is registered with release-please', () => {
    expect(checkReleaseFiles({ root })).toEqual([]);
  });

  it('manifest.json tools[] and the README name exactly the served tools', async () => {
    expect(checkManifestRoster({ root, registered: await servedTools(), readme: true })).toEqual([]);
  });
});
