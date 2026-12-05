import { vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/server';
import { listRegisteredTools, type ListedTool } from '@chrischall/mcp-utils/test';
import type { ResyClient } from '../src/client.js';
import { registerHealthcheckTools } from '../src/tools/healthcheck.js';
import { registerUserTools } from '../src/tools/user.js';
import { registerVenueTools } from '../src/tools/venues.js';
import { registerReservationTools } from '../src/tools/reservations.js';
import { registerFavoriteTools } from '../src/tools/favorites.js';
import { registerNotifyTools } from '../src/tools/notify.js';

/** Every registrar src/index.ts wires, in its order. */
export const REGISTRARS = [
  registerUserTools,
  registerHealthcheckTools,
  registerVenueTools,
  registerReservationTools,
  registerFavoriteTools,
  registerNotifyTools,
] as const;

/** Register every tool group against `client` on one server. */
export function registerAll(server: McpServer, client: ResyClient): void {
  for (const register of REGISTRARS) register(server, client);
}

/**
 * The full served `tools/list` (annotations, inputSchema and `_meta` included),
 * registered in-process against a stub client — what a host actually reads.
 */
export async function servedTools(
  client: ResyClient = { request: vi.fn(), describeCredential: vi.fn() } as unknown as ResyClient,
): Promise<ListedTool[]> {
  return listRegisteredTools((server) => registerAll(server, client));
}
