// SPDX-License-Identifier: AGPL-3.0-only
import { createApp } from '../src/server.js';
import { makePublicRequester } from '../src/network.js';

// The native runner owns the single process lock and QQ Gateway. This listener
// preserves the old authenticated MCP tools/outbox without starting another
// consumer or routing new QQ input into MCP Events.
export async function startMcpCompatibility(config, { gateway, send, resumeGroupQueue = false, nativeStatus, appFactory = createApp } = {}) {
  if (config.qqTransport !== 'gateway') throw new Error('compat_requires_gateway_only');
  let app;
  try {
    send ??= makePublicRequester({ proxyEnv: {} });
    app = appFactory(config, { send, worker: true, approvedLive: true, nativeStatus });
    const backlog = app.bridge.store.get("SELECT count(*) n FROM jobs WHERE state IN ('pending','processing')");
    if (backlog.n && !resumeGroupQueue) throw new Error('old_event_queue_must_drain_before_cutover');
    app.attachGateway(gateway);
    await app.listen();
    return { app, close: () => app.close() };
  } catch (error) {
    await app?.close();
    throw error;
  }
}
