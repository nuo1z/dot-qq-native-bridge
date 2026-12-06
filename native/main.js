// SPDX-License-Identifier: AGPL-3.0-only
import { setTimeout as delay } from 'node:timers/promises';
import { access } from 'node:fs/promises';
import { createServiceSender } from '../src/network.js';
import { createQqClient } from '../src/qq.js';
import { createMediaReader } from '../src/qq-media.js';
import { makePublicWebSocket } from '../src/gateway-network.js';
import { acquireModeLock } from '../src/bridge-mode.js';
import { NativeStore } from './store.js';
import { NativeBridge, NativeGateway } from './bridge.js';
import { DotClient } from './sidecar-client.js';
import { readNativeConfig, prepareDataDirectory } from './config.js';
import { readConfig } from '../src/config.js';
import { startMcpCompatibility } from './mcp-compat.js';
import { safeDiagnostic, makeStreamDiagnosticLogger } from './diagnostics.js';

const write = value => process.stdout.write(JSON.stringify(value) + '\n');
const mode = process.argv[2];
if (!['--check','--probe','--run','--status'].includes(mode)) {
  write({ version: '0.1.0-preview.2', usage: 'node --env-file=/private/native.env native/main.js --check|--probe|--run|--status', started: false });
} else {
  let dot, store, gateway, release, compatibility;
  let interrupted = false;
  const stop = () => { interrupted = true; };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    const settings = readNativeConfig();
    await access(settings.binary);
    if (mode === '--check') write({ configuration_ready: true, network_tested: false });
    else if (mode === '--status') {
      // Do not open the mutable store while another native process is running.
      release = acquireModeLock(settings.lockDirectory, 'qq', settings.config.qqAppId, 'tunnel');
      prepareDataDirectory(settings.config); store = new NativeStore(settings.config);
      write({ queue: store.counts(), linked: !!store.meta('identity') });
    } else {
      if (mode === '--run') {
        // This is the SAME AppID lock used by the old service, even with a new DB.
        // 'tunnel' is the upstream lock metadata enum, not our input transport.
        release = acquireModeLock(settings.lockDirectory, 'qq', settings.config.qqAppId, 'tunnel');
        prepareDataDirectory(settings.config); store = new NativeStore(settings.config);
      }
      dot = new DotClient(settings.binary);
      dot.on('diagnostic', makeStreamDiagnosticLogger(write));
      dot.on('credentials', value => { if (store) store.setMeta('credentials', value); });
      const previous = store?.meta('identity');
      const identity = await dot.call('init', { credentials: store?.meta('credentials') || settings.credentials,
        account: previous?.account || settings.expectedAccount, room: previous?.room || settings.expectedRoom });
      delete settings.credentials;
      write({ event: 'dot_connected', mode, input_transport: 'native-web', qq_connected: false });
      if (mode === '--run') {
        store.bind(identity);
        // QQ stays direct regardless of the parent shell's proxy environment.
        const send = createServiceSender({ proxyEnv: {} });
        const bridge = new NativeBridge({ config: settings.config, store, dot, qq: createQqClient(settings.config, send), readMedia: createMediaReader(send), report: write });
        bridge.connected = true;
        gateway = new NativeGateway(bridge, { connectSocket: makePublicWebSocket({ proxyEnv: {} }), report: value => write({ event: 'qq_gateway', ...value }) });
        dot.on('stopped', () => { bridge.connected = false; if (!interrupted) { stop(); process.exitCode = 1; } });
        let wake = true;
        dot.on('wake', () => { wake = true; });
        if (process.env.NATIVE_RETAIN_MCP === '1') {
          const legacy = readConfig(process.env);
          if (legacy.authMode !== 'tunnel-service' || legacy.tunnelServiceOperation !== 'live' || legacy.dbPath === settings.config.dbPath) throw new Error('invalid_compat_configuration');
          compatibility = await startMcpCompatibility(legacy, { gateway, resumeGroupQueue: !!store.meta('mcp_group_queue'), nativeStatus:()=>bridge.pollStatus() });
          if (legacy.interaction?.groups?.some(rule => rule.enabled)) {
            bridge.groupEvents = compatibility.app.bridge;
            store.setMeta('mcp_group_queue', true);
          }
          write({ event: 'mcp_tools_preserved', native_input: true });
        }
        await gateway.start();
        let nextPoll = 0;
        while (!interrupted) {
          if (wake || Date.now() >= nextPoll || store.next('stage', Date.now()) || store.next('in', Date.now()) || store.next('out', Date.now())) {
            const poll = wake || Date.now() >= nextPoll;
            wake = false;
            await bridge.tick({poll});
            if (poll) nextPoll = Date.now() + (bridge.pollStatus().dot_poll_failures ? 3000 : 30000);
          }
          await delay(100);
        }
        bridge.connected = false;
      }
    }
  } catch (error) {
    // Never log the raw exception: provider errors may contain account content.
    write({ event: 'native_stopped', reason: ['login_required','no_dot','provider_unavailable'].includes(error?.code) ? error.code : error?.code === 'ENOENT' ? 'required_file_missing' : 'configuration_login_or_lock_failed', diagnostic:safeDiagnostic(error?.diagnostic) });
    process.exitCode = 1;
  } finally {
    interrupted = true;
    await gateway?.stop(); await compatibility?.close(); await dot?.close(); store?.close(); release?.();
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
  }
}
