import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

async function pickTwoDistinctPorts(): Promise<readonly [number, number]> {
  const [first, second] = await pickDistinctEphemeralPorts(2);
  if (first === undefined || second === undefined) {
    throw new Error('failed to pick two distinct ephemeral ports');
  }
  return [first, second];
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

/** Capture unspied fs primitives so a simulated peer reclaim never recurses into test spies. */
function captureRawFs() {
  return {
    writeFileSync: fs.writeFileSync.bind(fs),
    linkSync: fs.linkSync.bind(fs),
    unlinkSync: fs.unlinkSync.bind(fs),
  };
}

/** Run a peer stale-lock reclaim following the `<lockPath>.reclaim` mutex + atomic link protocol. */
function tryPeerReclaim(
  lockPath: string,
  payload: string,
  rawFs: ReturnType<typeof captureRawFs>,
): boolean {
  const reclaimPath = `${lockPath}.reclaim`;
  try {
    rawFs.writeFileSync(reclaimPath, payload, { flag: 'wx' });
  } catch {
    return false;
  }
  const tmpPath = `${lockPath}.peer.tmp`;
  try {
    try {
      rawFs.unlinkSync(lockPath);
    } catch {
      // Lock may already have been unlinked.
    }
    rawFs.writeFileSync(tmpPath, payload, { flag: 'wx' });
    try {
      rawFs.linkSync(tmpPath, lockPath);
      return true;
    } catch {
      return false;
    } finally {
      try {
        rawFs.unlinkSync(tmpPath);
      } catch {
        // Best-effort temp cleanup.
      }
    }
  } finally {
    try {
      rawFs.unlinkSync(reclaimPath);
    } catch {
      // Best-effort mutex cleanup.
    }
  }
}

async function setupLockedPortFixture(content: string): Promise<{
  readonly lockDir: string;
  readonly port: number;
  readonly fallbackPort: number;
  readonly lockPath: string;
}> {
  const lockDir = makeTempDir();
  const [port, fallbackPort] = await pickTwoDistinctPorts();
  const lockPath = path.join(lockDir, `${port}.lock`);
  fs.writeFileSync(lockPath, content);
  return { lockDir, port, fallbackPort, lockPath };
}

async function runInterleavedReclaim(options: {
  readonly deadPid: number;
  readonly firstRunId: string;
  readonly peerRunId: string;
  readonly hook: 'before-unlink' | 'after-read';
}): Promise<{
  readonly lockDir: string;
  readonly port: number;
  readonly fallbackPort: number;
  readonly lockPath: string;
  readonly reservedPorts: readonly number[];
  readonly peerRan: boolean;
  readonly peerWon: boolean;
}> {
  const fixture = await setupLockedPortFixture(JSON.stringify({ pid: options.deadPid, runId: 'deadbeef' }));
  const rawFs = captureRawFs();
  const peerPayload = JSON.stringify({ pid: process.pid, runId: options.peerRunId });
  let peerRan = false;
  let peerWon = false;

  const restore =
    options.hook === 'before-unlink'
      ? (() => {
          const spy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
            if (!peerRan && String(target) === fixture.lockPath) {
              peerRan = true;
              peerWon = tryPeerReclaim(fixture.lockPath, peerPayload, rawFs);
            }
            rawFs.unlinkSync(target);
          });
          return () => spy.mockRestore();
        })()
      : (() => {
          const realReadFileSync = fs.readFileSync.bind(fs);
          const spy = vi
            .spyOn(fs, 'readFileSync')
            .mockImplementation((...args: Parameters<typeof fs.readFileSync>) => {
              const content = realReadFileSync(...args);
              if (!peerRan && String(args[0]) === fixture.lockPath) {
                peerRan = true;
                peerWon = tryPeerReclaim(fixture.lockPath, peerPayload, rawFs);
              }
              return content;
            });
          return () => spy.mockRestore();
        })();

  try {
    const reservation = await reserveOrFail(1, {
      lockDir: fixture.lockDir,
      runId: options.firstRunId,
      pickCandidate: sequencePicker(fixture.port, fixture.fallbackPort),
    });
    return {
      ...fixture,
      reservedPorts: reservation.ports,
      peerRan,
      peerWon,
    };
  } finally {
    restore();
  }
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

  it('CONTRACT: serializes interleaved dead-pid reclaims with a .reclaim mutex so exactly one claimant wins', async () => {
    const deadPid = await spawnAndExitPid();

    // Window 1: second claimant runs right before the first claimant unlinks the stale lock.
    const beforeUnlink = await runInterleavedReclaim({
      deadPid,
      firstRunId: 'aaaa1111',
      peerRunId: 'bbbb1111',
      hook: 'before-unlink',
    });
    const firstWonWindow1 = beforeUnlink.reservedPorts.includes(beforeUnlink.port);
    expect(beforeUnlink.peerRan).toBe(true);
    expect(Number(firstWonWindow1) + Number(beforeUnlink.peerWon)).toBe(1);
    expect(firstWonWindow1).toBe(true);
    expect(JSON.parse(fs.readFileSync(beforeUnlink.lockPath, 'utf8'))).toEqual({
      pid: process.pid,
      runId: 'aaaa1111',
    });
    expect(fs.readdirSync(beforeUnlink.lockDir)).toEqual([`${beforeUnlink.port}.lock`]);

    // Window 2: second claimant completes its reclaim between the first claimant's read and mutex acquire.
    const afterRead = await runInterleavedReclaim({
      deadPid,
      firstRunId: 'aaaa2222',
      peerRunId: 'bbbb2222',
      hook: 'after-read',
    });
    const firstWonWindow2 = afterRead.reservedPorts.includes(afterRead.port);
    expect(afterRead.peerRan).toBe(true);
    expect(Number(firstWonWindow2) + Number(afterRead.peerWon)).toBe(1);
    expect(afterRead.peerWon).toBe(true);
    expect(afterRead.reservedPorts).toEqual([afterRead.fallbackPort]);
    expect(JSON.parse(fs.readFileSync(afterRead.lockPath, 'utf8'))).toEqual({
      pid: process.pid,
      runId: 'bbbb2222',
    });
    expect(fs.readdirSync(afterRead.lockDir).sort()).toEqual(
      [`${afterRead.port}.lock`, `${afterRead.fallbackPort}.lock`].sort(),
    );
  });

  it('CONTRACT: treats a dead-pid lock as busy while another claimant holds its .reclaim mutex', async () => {
    const deadPid = await spawnAndExitPid();
    const stalePayload = JSON.stringify({ pid: deadPid, runId: 'deadbeef' });
    const { lockDir, port, fallbackPort, lockPath } = await setupLockedPortFixture(stalePayload);
    const reclaimPath = `${lockPath}.reclaim`;
    fs.writeFileSync(reclaimPath, JSON.stringify({ pid: process.pid, runId: 'holder01' }));

    const reservation = await reserveOrFail(1, {
      lockDir,
      runId: 'aaaa3333',
      pickCandidate: sequencePicker(port, fallbackPort),
    });

    expect(reservation.ports).toEqual([fallbackPort]);
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(stalePayload);
    expect(fs.existsSync(reclaimPath)).toBe(true);
  });

  it('CONTRACT: release only unlinks lock files whose pid and runId still match this reservation', async () => {
    const lockDir = makeTempDir();
    const ports = await pickTwoDistinctPorts();
    const foreignPayloads = [
      JSON.stringify({ pid: process.pid, runId: 'bbbb5555' }),
      JSON.stringify({ pid: process.pid + 1, runId: 'aaaa4444' }),
    ] as const;

    for (const [index, port] of ports.entries()) {
      const foreignPayload = foreignPayloads[index];
      if (foreignPayload === undefined) {
        throw new Error('missing foreign payload');
      }
      const reservation = await reserveOrFail(1, { lockDir, runId: 'aaaa4444', pickCandidate: () => port });
      const lockPath = path.join(lockDir, `${port}.lock`);
      fs.writeFileSync(lockPath, foreignPayload);
      reservation.release();
      expect(fs.existsSync(lockPath)).toBe(true);
      expect(fs.readFileSync(lockPath, 'utf8')).toBe(foreignPayload);
    }
  });

  it('CONTRACT: publishes port locks atomically via linkSync without leaving temp files', async () => {
    const lockDir = makeTempDir();
    const port = await pickEphemeralPort();
    const lockPath = path.join(lockDir, `${port}.lock`);
    const linkSpy = vi.spyOn(fs, 'linkSync');

    try {
      const reservation = await reserveOrFail(1, { lockDir, runId: 'pub12345', pickCandidate: () => port });
      expect(reservation.ports).toEqual([port]);
      expect(linkSpy).toHaveBeenCalledTimes(1);
      const [srcPath, dstPath] = linkSpy.mock.calls[0] ?? [];
      expect(String(dstPath)).toBe(lockPath);
      expect(path.dirname(String(srcPath))).toBe(lockDir);
      expect(String(srcPath).endsWith('.lock')).toBe(false);
      expect(fs.readdirSync(lockDir)).toEqual([`${port}.lock`]);
    } finally {
      linkSpy.mockRestore();
    }
  });

  it('CONTRACT: reclaims an empty lock aged past 30s through the .reclaim mutex', async () => {
    const { lockDir, port, fallbackPort, lockPath } = await setupLockedPortFixture('');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, past, past);

    // While .reclaim is held, even an aged invalid lock is treated as busy.
    const reclaimPath = `${lockPath}.reclaim`;
    fs.writeFileSync(reclaimPath, JSON.stringify({ pid: process.pid, runId: 'holder02' }));
    const skipped = await reserveOrFail(1, {
      lockDir,
      runId: 'skip1111',
      pickCandidate: sequencePicker(port, fallbackPort),
    });
    expect(skipped.ports).toEqual([fallbackPort]);
    expect(fs.readFileSync(lockPath, 'utf8')).toBe('');
    fs.unlinkSync(reclaimPath);

    // Once .reclaim is free, the aged empty lock is reclaimed cleanly.
    const reclaimed = await reserveOrFail(1, { lockDir, runId: 'aged2222', pickCandidate: () => port });
    expect(reclaimed.ports).toEqual([port]);
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8'))).toEqual({
      pid: process.pid,
      runId: 'aged2222',
    });
    expect(fs.readdirSync(lockDir).filter((entry) => !entry.endsWith('.lock'))).toEqual([]);
  });

  it('GUARD: does not reclaim a fresh empty or corrupt lock file', async () => {
    const { lockDir, port, fallbackPort, lockPath } = await setupLockedPortFixture('');
    const reservation = await reserveOrFail(1, {
      lockDir,
      runId: 'fresh111',
      pickCandidate: sequencePicker(port, fallbackPort),
    });

    expect(reservation.ports).toEqual([fallbackPort]);
    expect(fs.readFileSync(lockPath, 'utf8')).toBe('');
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
