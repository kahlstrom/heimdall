/**
 * Per-run localhost TCP port reservation and short run id generation.
 *
 * Candidates are probed on both 127.0.0.1 and 0.0.0.0 (macOS allows a wildcard
 * bind alongside a loopback bind, so both addresses must be free), then claimed
 * atomically by writing a temp file in `lockDir` and hard-linking it to
 * `<lockDir>/<port>.lock` so concurrent Heimdall runs never see partial locks
 * or hand out the same port. Stale locks (dead pid or invalid files aged past
 * 30s) are reclaimed under a `<port>.lock.reclaim` mutex.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { err, errorMessage, isRecord, ok, type Result } from './types.js';

const MIN_PORT_COUNT = 1;
const MAX_PORT_COUNT = 16;
const MIN_TCP_PORT = 1;
const MAX_TCP_PORT = 65535;
const MAX_ATTEMPTS_PER_PORT = 32;
const STALE_INVALID_LOCK_MS = 30_000;
const DEFAULT_LOCK_DIR_NAME = 'heimdall-ports';

export type PortReservation = {
  readonly ports: readonly number[];
  release(): void;
};

export type ReservePortsOptions = {
  /** Directory for `<port>.lock` files. Defaults to `path.join(os.tmpdir(), 'heimdall-ports')`. */
  readonly lockDir?: string;
  /** Optional run identifier recorded in each lock file alongside `pid`. */
  readonly runId?: string;
  /**
   * Deterministic candidate seam for tests. When provided, each returned port is
   * still probed on 127.0.0.1 and 0.0.0.0 and locked in `lockDir`.
   */
  readonly pickCandidate?: () => Promise<number> | number;
};

type ProbeResult =
  | { readonly kind: 'ok'; readonly port: number }
  | { readonly kind: 'busy' }
  | { readonly kind: 'error'; readonly message: string };

type ClaimResult =
  | { readonly kind: 'claimed' }
  | { readonly kind: 'busy' }
  | { readonly kind: 'error'; readonly message: string };

/** Generate a short 8-character lowercase hex run identifier. */
export function newRunId(): string {
  return randomBytes(4).toString('hex');
}

function errorCode(cause: unknown): string | undefined {
  if (isRecord(cause) && typeof cause.code === 'string') {
    return cause.code;
  }
  return undefined;
}

function unlinkBestEffort(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Best-effort cleanup: file may already be gone or running inside an exit hook.
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    // ESRCH means the process does not exist; EPERM means it exists under another user.
    return errorCode(cause) !== 'ESRCH';
  }
}

type LockHolder =
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'valid'; readonly pid: number; readonly runId: string | undefined };

type LockState = 'missing' | 'stale' | 'busy';

function readLockHolder(lockPath: string): LockHolder {
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (cause) {
    return errorCode(cause) === 'ENOENT' ? { kind: 'missing' } : { kind: 'invalid' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'invalid' };
  }
  if (!isRecord(parsed)) {
    return { kind: 'invalid' };
  }
  const pid = parsed.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return { kind: 'invalid' };
  }
  const runId = parsed.runId;
  if (runId !== undefined && typeof runId !== 'string') {
    return { kind: 'invalid' };
  }
  return { kind: 'valid', pid, runId };
}

function isInvalidLockStale(lockPath: string): LockState {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockPath);
  } catch (cause) {
    return errorCode(cause) === 'ENOENT' ? 'missing' : 'busy';
  }
  if (!stat.isFile()) {
    return 'busy';
  }
  return Date.now() - stat.mtimeMs >= STALE_INVALID_LOCK_MS ? 'stale' : 'busy';
}

function inspectLock(lockPath: string): LockState {
  const holder = readLockHolder(lockPath);
  if (holder.kind === 'missing') {
    return 'missing';
  }
  if (holder.kind === 'invalid') {
    return isInvalidLockStale(lockPath);
  }
  return isPidAlive(holder.pid) ? 'busy' : 'stale';
}

function tryWriteExclusive(lockPath: string, payload: string): ClaimResult {
  const lockDir = path.dirname(lockPath);
  const tmpPath = path.join(
    lockDir,
    `.${path.basename(lockPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, payload, { flag: 'wx' });
  } catch (cause) {
    if (errorCode(cause) !== 'EEXIST') {
      unlinkBestEffort(tmpPath);
    }
    return {
      kind: 'error',
      message: `failed to write port lock ${lockPath}: ${errorMessage(cause)}`,
    };
  }

  try {
    fs.linkSync(tmpPath, lockPath);
    return { kind: 'claimed' };
  } catch (cause) {
    if (errorCode(cause) === 'EEXIST') {
      return { kind: 'busy' };
    }
    return {
      kind: 'error',
      message: `failed to write port lock ${lockPath}: ${errorMessage(cause)}`,
    };
  } finally {
    unlinkBestEffort(tmpPath);
  }
}

function claimPortLock(lockPath: string, payload: string): ClaimResult {
  const initial = tryWriteExclusive(lockPath, payload);
  if (initial.kind !== 'busy') {
    return initial;
  }

  const state = inspectLock(lockPath);
  if (state === 'missing') {
    return tryWriteExclusive(lockPath, payload);
  }
  if (state === 'busy') {
    return { kind: 'busy' };
  }

  // Serialize stale-lock reclaim so two claimants never unlink each other's fresh lock.
  const reclaimPath = `${lockPath}.reclaim`;
  try {
    fs.writeFileSync(reclaimPath, payload, { flag: 'wx' });
  } catch (cause) {
    if (errorCode(cause) === 'EEXIST') {
      return { kind: 'busy' };
    }
    return {
      kind: 'error',
      message: `failed to create port reclaim lock ${reclaimPath}: ${errorMessage(cause)}`,
    };
  }

  try {
    const current = inspectLock(lockPath);
    if (current === 'missing') {
      return tryWriteExclusive(lockPath, payload);
    }
    if (current !== 'stale') {
      return { kind: 'busy' };
    }
    try {
      fs.unlinkSync(lockPath);
    } catch (cause) {
      if (errorCode(cause) !== 'ENOENT') {
        return { kind: 'busy' };
      }
    }
    return tryWriteExclusive(lockPath, payload);
  } finally {
    unlinkBestEffort(reclaimPath);
  }
}

function probeBind(host: string, port: number): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const finish = (result: ProbeResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };

    server.once('error', (cause: NodeJS.ErrnoException) => {
      if (cause.code === 'EADDRINUSE') {
        finish({ kind: 'busy' });
        return;
      }
      finish({ kind: 'error', message: `port probe on ${host}:${port} failed: ${errorMessage(cause)}` });
    });

    server.once('listening', () => {
      const address = server.address();
      const boundPort = address !== null && typeof address !== 'string' ? address.port : undefined;
      server.close(() => {
        if (boundPort === undefined) {
          finish({ kind: 'error', message: `port probe on ${host}:${port} returned no TCP port` });
          return;
        }
        finish({ kind: 'ok', port: boundPort });
      });
    });

    server.listen({ host, port });
  });
}

async function nextFreeCandidate(
  pickCandidate: ReservePortsOptions['pickCandidate'],
  claimed: ReadonlySet<number>,
): Promise<ProbeResult> {
  let port: number;
  if (pickCandidate !== undefined) {
    port = await pickCandidate();
    if (!Number.isInteger(port) || port < MIN_TCP_PORT || port > MAX_TCP_PORT) {
      return {
        kind: 'error',
        message: `invalid candidate port ${port}: expected an integer between ${MIN_TCP_PORT} and ${MAX_TCP_PORT}`,
      };
    }
    if (claimed.has(port)) {
      return { kind: 'busy' };
    }
    const loopback = await probeBind('127.0.0.1', port);
    if (loopback.kind !== 'ok') {
      return loopback;
    }
  } else {
    const loopback = await probeBind('127.0.0.1', 0);
    if (loopback.kind !== 'ok') {
      return loopback;
    }
    port = loopback.port;
    if (claimed.has(port)) {
      return { kind: 'busy' };
    }
  }

  const wildcard = await probeBind('0.0.0.0', port);
  if (wildcard.kind !== 'ok') {
    return wildcard;
  }
  return { kind: 'ok', port };
}

function formatLockPayload(runId: string | undefined): string {
  return runId !== undefined
    ? JSON.stringify({ pid: process.pid, runId })
    : JSON.stringify({ pid: process.pid });
}

/**
 * Reserve `count` distinct free localhost TCP ports (1..16) and create lock
 * files in `lockDir` so concurrent Heimdall runs skip them. Call `release()`
 * synchronously on teardown or exit to remove the locks created by this call.
 */
export async function reservePorts(
  count: number,
  options?: ReservePortsOptions,
): Promise<Result<PortReservation>> {
  if (!Number.isInteger(count) || count < MIN_PORT_COUNT || count > MAX_PORT_COUNT) {
    return err(`invalid port count ${count}: expected an integer between ${MIN_PORT_COUNT} and ${MAX_PORT_COUNT}`);
  }

  const lockDir = options?.lockDir ?? path.join(os.tmpdir(), DEFAULT_LOCK_DIR_NAME);
  try {
    fs.mkdirSync(lockDir, { recursive: true });
  } catch (cause) {
    return err(`failed to create port lock directory ${lockDir}: ${errorMessage(cause)}`);
  }

  const expectedRunId = options?.runId;
  const payload = formatLockPayload(expectedRunId);
  const maxAttempts = count * MAX_ATTEMPTS_PER_PORT;
  const claimedPorts: number[] = [];
  const claimedSet = new Set<number>();
  const claimedLockPaths: string[] = [];

  let released = false;
  const release = (): void => {
    if (released) {
      return;
    }
    released = true;
    for (const lockPath of claimedLockPaths) {
      const holder = readLockHolder(lockPath);
      if (holder.kind === 'valid' && holder.pid === process.pid && holder.runId === expectedRunId) {
        unlinkBestEffort(lockPath);
      }
    }
  };

  try {
    for (let attempt = 0; attempt < maxAttempts && claimedPorts.length < count; attempt += 1) {
      const candidate = await nextFreeCandidate(options?.pickCandidate, claimedSet);
      if (candidate.kind === 'error') {
        release();
        return err(candidate.message);
      }
      if (candidate.kind === 'busy') {
        continue;
      }

      const lockPath = path.join(lockDir, `${candidate.port}.lock`);
      const claim = claimPortLock(lockPath, payload);
      if (claim.kind === 'error') {
        release();
        return err(claim.message);
      }
      if (claim.kind === 'busy') {
        continue;
      }

      claimedPorts.push(candidate.port);
      claimedSet.add(candidate.port);
      claimedLockPaths.push(lockPath);
    }
  } catch (cause) {
    release();
    return err(`failed to reserve ports: ${errorMessage(cause)}`);
  }

  if (claimedPorts.length < count) {
    const reserved = claimedPorts.length;
    release();
    return err(`failed to reserve ${count} free port(s) after ${maxAttempts} attempts (reserved ${reserved})`);
  }

  return ok({
    ports: Object.freeze(claimedPorts),
    release,
  });
}
