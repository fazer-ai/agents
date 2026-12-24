import type { Client } from "pg";
import logger from "@/api/lib/logger";
import { runtimePoolOptions } from "@/api/lib/pool-options";
import config from "@/config";
import { withKeyedQueue } from "@/lib/locks";

// Holds one customer of one inbox while a dispatch looks for their contact and conversation and opens
// what is missing, so two messages for the same person never open two of either. Within the process it
// is a queue, and across processes a session advisory lock. That lock lives on one connection for the
// whole process, outside the pools: what runs under it is calls to Chatwoot, and a transaction kept
// open across them would take a connection a customer turn needs. The connection opens with the first
// hold and closes with the last one, and closing it releases whatever it held.

export type HoldConnection = Pick<Client, "query" | "end">;

export interface CustomerHoldDeps {
  connect?: () => Promise<HoldConnection>;
  waitMs?: number;
  queryMs?: number;
}

// How long the customer is waited for when another process holds them. Past it the dispatch goes on:
// a message that may open a second conversation is better than one that is not sent.
const HOLD_WAIT_MS = 60_000;
const HOLD_POLL_MS = 100;
const HOLD_POLL_MAX_MS = 1_000;
const HOLD_QUERY_MS = 5_000;

async function openConnection(): Promise<HoldConnection> {
  const { Client: Bounded, ...options } = runtimePoolOptions(
    config.databaseUrl,
    1,
  );
  const client = new Bounded(options);
  // Before the connect, so a drop at any moment loses the locks and never the process.
  client.on("error", (err) => {
    logger.warn({ err }, "proactive message: the hold connection dropped");
  });
  await client.connect();
  return client;
}

async function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("the hold connection did not answer in time")),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

interface SharedConnection {
  opening: Promise<HoldConnection>;
  users: number;
}

let instances = 0;
// The holds of one process share the connection. Each keeps the one it started on: after a failure
// the next hold opens another, and the old one closes with its last user.
export class CustomerHolds {
  private current: SharedConnection | null = null;
  // Each instance queues on its own, as each process does.
  private readonly queue = `proactive-customer:${++instances}`;

  constructor(private readonly deps: CustomerHoldDeps = {}) {}

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    // Counted from here, so the messages of one customer queued behind a hold another process keeps
    // spend the wait together, not one after the other.
    const deadline = Date.now() + (this.deps.waitMs ?? HOLD_WAIT_MS);
    return withKeyedQueue(`${this.queue}:${key}`, () =>
      this.runLocked(key, deadline, fn),
    );
  }

  private async runLocked<T>(
    key: string,
    deadline: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    const shared = this.join();
    try {
      const locked = await this.lock(shared, key, deadline);
      try {
        return await fn();
      } finally {
        if (locked) await this.unlock(shared, key);
      }
    } finally {
      this.leave(shared);
    }
  }

  private join(): SharedConnection {
    if (!this.current) {
      const opening = (this.deps.connect ?? openConnection)();
      // Each user reads the failure on its own await.
      opening.catch(() => {});
      this.current = { opening, users: 0 };
    }
    this.current.users++;
    return this.current;
  }

  private leave(shared: SharedConnection): void {
    shared.users--;
    if (shared.users > 0) return;
    if (this.current === shared) this.current = null;
    void shared.opening
      .then((c) => bounded(c.end(), this.queryMs))
      .catch(() => {});
  }

  private get queryMs(): number {
    return this.deps.queryMs ?? HOLD_QUERY_MS;
  }

  // False when the customer could not be held: the connection failed, or another process still holds
  // them at the deadline.
  private async lock(
    shared: SharedConnection,
    key: string,
    deadline: number,
  ): Promise<boolean> {
    try {
      const connection = await shared.opening;
      for (let pause = HOLD_POLL_MS; ; pause *= 2) {
        const got = await bounded(
          connection.query<{ ok: boolean }>(
            "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok",
            [`proactive-customer:${key}`],
          ),
          this.queryMs,
        );
        if (got.rows[0]?.ok) return true;
        const left = deadline - Date.now();
        if (left <= 0) break;
        const wait = Math.min(pause, HOLD_POLL_MAX_MS, left);
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
      logger.warn(
        "proactive message: another process still holds this customer, going on without the hold",
      );
    } catch (err) {
      this.discard(shared);
      logger.warn(
        { err },
        "proactive message: the customer could not be held, going on without the hold",
      );
    }
    return false;
  }

  private async unlock(shared: SharedConnection, key: string): Promise<void> {
    try {
      const connection = await shared.opening;
      await bounded(
        connection.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [
          `proactive-customer:${key}`,
        ]),
        this.queryMs,
      );
    } catch (err) {
      // Closing the connection releases the lock, which happens with its last user.
      this.discard(shared);
      logger.warn(
        { err },
        "proactive message: a customer hold did not release",
      );
    }
  }

  private discard(shared: SharedConnection): void {
    if (this.current === shared) this.current = null;
  }
}

export const customerHolds = new CustomerHolds();
