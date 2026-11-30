import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  newRunId,
  reservePorts,
  type PortReservation,
  type ReservePortsOptions,
} from './ports.js';

const tempDirs: string[] = [];
const openServers: net.Server[] = [];
const activeReservations: PortReservation[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-ports-test-'));
  tempDirs.push(dir);
  return dir;
}

function listenOn(host: string, port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ host, port }, () => {
      openServers.push(server);
      resolve(server);
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  const idx = openServers.indexOf(server);
  if (idx !== -1) {
    openServers.splice(idx, 1);
  }
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

function serverPort(server: net.Server): number {
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected TCP server address');
  }
  return address.port;
}

/** Pick a currently free ephemeral port by binding port 0 on 127.0.0.1 and closing it. */
async function pickEphemeralPort(): Promise<number> {
  const server = await listenOn('127.0.0.1', 0);
  const port = serverPort(server);
  await closeServer(server);
  return port;
}

async function pickDistinctEphemeralPorts(count: number, avoid: readonly number[] = []): Promise<number[]> {
  const excluded = new Set(avoid);
  const picked: number[] = [];
  const maxTries = (count + avoid.length) * 16;
  for (let tries = 0; tries < maxTries && picked.length < count; tries += 1) {
    const port = await pickEphemeralPort();
    if (!excluded.has(port)) {
      excluded.add(port);
      picked.push(port);
    }
  }
  if (picked.length < count) {
    throw new Error(`failed to pick ${count} distinct ephemeral ports`);
  }
  return picked;
}

async function pickDistinctEphemeralPort(avoid: number): Promise<number> {
  const [port] = await pickDistinctEphemeralPorts(1, [avoid]);
  if (port === undefined) {
    throw new Error('failed to pick distinct ephemeral port');
  }
  return port;
}

function sequencePicker(first: number, fallback: number): () => number {
  let usedFirst = false;
  return () => {
    if (!usedFirst) {
      usedFirst = true;
      return first;
    }
    return fallback;
  };
}

async function reserveOrFail(count: number, options?: ReservePortsOptions): Promise<PortReservation> {
  const result = await reservePorts(count, options);
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected reservePorts(${count}) to succeed: ${result.error}`);
  }
  activeReservations.push(result.value);
  return result.value;
}

/** Spawn a short-lived Node child, wait for it to exit, and return its now-dead pid. */
function spawnAndExitPid(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const pid = child.pid;
    child.once('error', reject);
    child.once('close', () => {
      if (pid === undefined) {
        reject(new Error('spawned child had no pid'));
        return;
      }
      resolve(pid);
    });
  });
}

afterEach(async () => {
  while (activeReservations.length > 0) {
    activeReservations.pop()?.release();
  }
  while (openServers.length > 0) {
    const server = openServers.pop();
    if (server !== undefined) {
      await closeServer(server);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('reservePorts', () => {
  it('CONTRACT: AC1 reserves N distinct ports that bind on both 127.0.0.1 and 0.0.0.0 and creates lockDir', async () => {
    const baseDir = makeTempDir();
    const lockDir = path.join(baseDir, 'nested', 'locks');
    const runId = newRunId();
    const options: ReservePortsOptions = { lockDir, runId };

    const { ports } = await reserveOrFail(4, options);
    expect(ports).toHaveLength(4);
    expect(new Set(ports).size).toBe(4);

    for (const port of ports) {
      expect(Number.isInteger(port)).toBe(true);
      expect(port).toBeGreaterThanOrEqual(1);
      expect(port).toBeLessThanOrEqual(65535);

      const lockPath = path.join(lockDir, `${port}.lock`);
      const lockContent: unknown = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      expect(lockContent).toEqual({ pid: process.pid, runId });

      const loopback = await listenOn('127.0.0.1', port);
      expect(serverPort(loopback)).toBe(port);
      await closeServer(loopback);

      const wildcard = await listenOn('0.0.0.0', port);
      expect(serverPort(wildcard)).toBe(port);
      await closeServer(wildcard);
    }
  });

  it('CONTRACT: AC2 concurrent reservations sharing one lockDir never return the same port', async () => {
    const lockDir = makeTempDir();

    const reservations = await Promise.all(
      Array.from({ length: 8 }, () => reserveOrFail(2, { lockDir })),
    );

    const allPorts = reservations.flatMap((reservation) => reservation.ports);
    expect(allPorts).toHaveLength(16);
    expect(new Set(allPorts).size).toBe(16);
    for (const port of allPorts) {
      expect(fs.existsSync(path.join(lockDir, `${port}.lock`))).toBe(true);
    }
  });

  it('CONTRACT: AC2 concurrent reservations contending on identical candidate ports never collide', async () => {
    const lockDir = makeTempDir();
    const pool = await pickDistinctEphemeralPorts(16);

    const reservations = await Promise.all(
      Array.from({ length: 8 }, () => {
        let idx = 0;
        return reserveOrFail(2, {
          lockDir,
          pickCandidate: () => {
            const port = pool[idx % pool.length];
            idx += 1;
            if (port === undefined) {
              throw new Error('empty candidate pool');
            }
            return port;
          },
        });
      }),
    );

    const reserved = reservations.flatMap((reservation) => reservation.ports);
    expect(reserved).toHaveLength(16);
    expect(new Set(reserved).size).toBe(16);
  });

  it('CONTRACT: AC3 release deletes only its own lock files and is idempotent', async () => {
    const lockDir = makeTempDir();
    const unrelatedFile = path.join(lockDir, 'keep-me.txt');
    fs.writeFileSync(unrelatedFile, 'unrelated');

    const first = await reserveOrFail(2, { lockDir });
    const second = await reserveOrFail(1, { lockDir });

    const firstPorts = [...first.ports];
    const secondPort = second.ports[0];
    expect(secondPort).toBeDefined();

    first.release();

    for (const port of firstPorts) {
      expect(fs.existsSync(path.join(lockDir, `${port}.lock`))).toBe(false);
    }
    expect(fs.existsSync(path.join(lockDir, `${secondPort}.lock`))).toBe(true);
    expect(fs.existsSync(unrelatedFile)).toBe(true);

    // Re-claim one of first's released ports in a new reservation, then call first.release() again.
    const reclaimedPort = firstPorts[0];
    expect(reclaimedPort).toBeDefined();
    if (reclaimedPort === undefined) {
      return;
    }
    await reserveOrFail(1, { lockDir, pickCandidate: () => reclaimedPort });

    expect(() => first.release()).not.toThrow();
    expect(fs.existsSync(path.join(lockDir, `${reclaimedPort}.lock`))).toBe(true);
  });

  it('CONTRACT: AC3 reclaims a lock file whose pid is dead', async () => {
    const lockDir = makeTempDir();
    const deadPid = await spawnAndExitPid();
    const port = await pickEphemeralPort();
    const lockPath = path.join(lockDir, `${port}.lock`);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid, runId: 'deadbeef' }));

    const reservation = await reserveOrFail(1, { lockDir, pickCandidate: () => port });

    expect(reservation.ports).toEqual([port]);
    const updated: unknown = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    expect(updated).toEqual({ pid: process.pid });
  });

  it('CONTRACT: AC3 does not reclaim a lock file whose pid is alive', async () => {
    const lockDir = makeTempDir();
    const lockedPort = await pickEphemeralPort();
    const freePort = await pickDistinctEphemeralPort(lockedPort);

    const existingPayload = JSON.stringify({ pid: process.pid, runId: 'live1234' });
    const lockedPath = path.join(lockDir, `${lockedPort}.lock`);
    fs.writeFileSync(lockedPath, existingPayload);

    const reservation = await reserveOrFail(1, {
      lockDir,
      pickCandidate: sequencePicker(lockedPort, freePort),
    });

    expect(reservation.ports).toEqual([freePort]);
    expect(fs.readFileSync(lockedPath, 'utf8')).toBe(existingPayload);
  });

  it.each(['127.0.0.1', '0.0.0.0'] as const)(
    'CONTRACT: AC5 skips a port occupied on %s and reserves the next free candidate',
    async (host) => {
      const lockDir = makeTempDir();
      const occupied = await listenOn(host, 0);
      const occupiedPort = serverPort(occupied);
      const freePort = await pickDistinctEphemeralPort(occupiedPort);

      const reservation = await reserveOrFail(1, {
        lockDir,
        pickCandidate: sequencePicker(occupiedPort, freePort),
      });

      expect(reservation.ports).toEqual([freePort]);
      expect(fs.existsSync(path.join(lockDir, `${occupiedPort}.lock`))).toBe(false);
    },
  );

  it('CONTRACT: AC5 returns err for invalid port counts without creating lockDir', async () => {
    const baseDir = makeTempDir();
    const lockDir = path.join(baseDir, 'should-not-exist');

    for (const badCount of [0, -1, 17, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = await reservePorts(badCount, { lockDir });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatch(/1.*16/);
      }
    }

    expect(fs.existsSync(lockDir)).toBe(false);
  });

  it('CONTRACT: AC5 returns err when candidate budget is exhausted and releases midway claims', async () => {
    const lockDir = makeTempDir();
    const occupied = await listenOn('127.0.0.1', 0);
    const occupiedPort = serverPort(occupied);
    const firstFree = await pickDistinctEphemeralPort(occupiedPort);

    const result = await reservePorts(2, {
      lockDir,
      pickCandidate: sequencePicker(firstFree, occupiedPort),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/attempt|candidate|reserve/i);
    }
    expect(fs.existsSync(path.join(lockDir, `${firstFree}.lock`))).toBe(false);
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });
});

describe('newRunId', () => {
  it('CONTRACT: AC4 returns 8 lowercase hex characters and differs across many calls', () => {
    const ids = Array.from({ length: 50 }, () => newRunId());
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{8}$/);
    }
    expect(new Set(ids).size).toBe(ids.length);
  });
});
