import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'fs';
import { dirname } from 'path';
import { IPCClient, IPCServer } from '../../../src/daemon/ipc-server';
import { getIpcPath } from '../../../src/utils/paths';

const servers: IPCServer[] = [];
const unixInstanceDirs = new Set<string>();

afterEach(async () => {
  try {
    await Promise.all(servers.splice(0).map(server => server.stop()));
  } finally {
    for (const instanceDir of unixInstanceDirs) {
      rmSync(instanceDir, { recursive: true, force: true });
    }
    unixInstanceDirs.clear();
  }
});

describe('IPC ping', () => {
  it('echoes the probe nonce so Windows liveness checks can verify the owner', async () => {
    const instanceId = `ping-test-${Date.now()}`;
    if (process.platform !== 'win32') {
      const instanceDir = dirname(getIpcPath(instanceId));
      mkdirSync(instanceDir, { recursive: true, mode: 0o700 });
      unixInstanceDirs.add(instanceDir);
    }
    const server = new IPCServer({} as any, instanceId);
    servers.push(server);
    await server.start();

    const client = new IPCClient(instanceId);
    const response = await client.send({ type: 'ping', nonce: 123456 });

    expect(response).toEqual({ success: true, pong: 123456 });
  });
});
