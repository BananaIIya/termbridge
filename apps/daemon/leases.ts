import { failResult, okResult, ReasonCode, type ToolResult } from "../../packages/protocol/index.js";

/** Write leases and pending claims: per-client, in-memory, gone with the daemon. */

export const DEFAULT_LEASE_MS = 15_000;
export const CLAIM_TTL_MS = 5 * 60 * 1000;
export const MAX_PENDING_CLAIMS = 16;

export type Lease = {
  clientId: string;
  until: number;
};

export class LeaseTable {
  private readonly leases = new Map<string, Lease>();

  get(id: string): Lease | undefined {
    return this.leases.get(id);
  }

  delete(id: string): void {
    this.leases.delete(id);
  }

  /** The current lease for display, or null once it expired. */
  info(id: string): { holder: string; until: number } | null {
    const lease = this.leases.get(id);
    if (!lease || lease.until <= Date.now()) return null;
    return { holder: lease.clientId, until: lease.until };
  }

  /** A write by `clientId`: refused while another client holds a current lease,
   *  otherwise takes or renews the lease for DEFAULT_LEASE_MS. */
  claimForWrite(id: string, clientId: string | undefined): ToolResult {
    const client = clientId || "anon";
    const current = this.leases.get(id);
    if (current && current.until > Date.now() && current.clientId !== client) {
      return failResult(ReasonCode.CONTROL_CONFLICT, `Write lease held by ${current.clientId} until ${new Date(current.until).toISOString()}`, {
        holder: current.clientId,
        until: current.until
      });
    }
    this.leases.set(id, { clientId: client, until: Date.now() + DEFAULT_LEASE_MS });
    return okResult({});
  }

  /** An explicit terminal.lease request. */
  acquire(id: string, clientId: string, ttlMs: number | undefined): ToolResult {
    const current = this.leases.get(id);
    if (current && current.until > Date.now() && current.clientId !== clientId) {
      return failResult(ReasonCode.CONTROL_CONFLICT, `Write lease held by ${current.clientId}`, {
        holder: current.clientId,
        until: current.until
      });
    }
    const ttl = Math.max(1000, Math.min(60_000, ttlMs ?? DEFAULT_LEASE_MS));
    const lease = { clientId, until: Date.now() + ttl };
    this.leases.set(id, lease);
    return okResult({ holder: clientId, until: lease.until, ttl_ms: ttl }, "Lease acquired");
  }

  release(id: string, clientId: string | undefined): ToolResult {
    const current = this.leases.get(id);
    if (current && clientId && current.clientId !== clientId && current.until > Date.now()) {
      return failResult(ReasonCode.CONTROL_CONFLICT, "Cannot release another client's lease");
    }
    this.leases.delete(id);
    return okResult({}, "Lease released");
  }

  /** Drop a client's lease on `id` only (detach of that client). */
  releaseFor(id: string, clientId: string): void {
    if (this.leases.get(id)?.clientId === clientId) this.leases.delete(id);
  }

  /** A disconnected client holds nothing. */
  releaseClient(clientId: string): void {
    for (const [id, lease] of this.leases) {
      if (lease.clientId === clientId) this.leases.delete(id);
    }
  }
}

export type PendingClaim = {
  token: string;
  name: string;
  projectRoot: string;
  cwd?: string;
  command?: string;
  cols?: number;
  rows?: number;
  createdAt: number;
  expiresAt: number;
  clientId?: string;
  consumed?: boolean;
  inFlight?: boolean;
};

export class ClaimStore {
  private readonly claims = new Map<string, PendingClaim>();

  get(token: string): PendingClaim | undefined {
    return this.claims.get(token);
  }

  delete(token: string): void {
    this.claims.delete(token);
  }

  sweep(): void {
    const now = Date.now();
    for (const [token, claim] of this.claims) {
      if (claim.expiresAt <= now) this.claims.delete(token);
    }
  }

  /** A new claim replaces any for the same project and name; the oldest go past the cap. */
  add(claim: PendingClaim): void {
    this.sweep();
    for (const [token, existing] of this.claims) {
      if (existing.projectRoot === claim.projectRoot && existing.name === claim.name) this.claims.delete(token);
    }
    while (this.claims.size >= MAX_PENDING_CLAIMS) {
      const oldest = [...this.claims.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
      if (!oldest) break;
      this.claims.delete(oldest[0]);
    }
    this.claims.set(claim.token, claim);
  }
}
