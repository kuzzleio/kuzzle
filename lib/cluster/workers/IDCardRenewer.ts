import { inspect } from "node:util";

import type { JSONObject } from "../../types/JSONObject";

// A default import, not `import Redis = require(...)`: the latter emits a real
// `require()` that vite cannot resolve for a `.ts` path, so any vitest spec
// reaching this module dies on "Cannot find module". It type-checks against
// `export =` under `esModuleInterop`. See ADR-0001, TD-49 (#2739).
import Redis from "../../service/cache/redis";
import { withTimeout } from "../../util/async";

/**
 * `redis.ts` uses `export =`, so it cannot also export this type. Deriving it
 * from the constructor keeps it tied to the real signature instead of to a copy
 * that can drift.
 */
type RedisServiceConfig = ConstructorParameters<typeof Redis>[0];

/**
 * What `idCardHandler.createIdCard()` sends this worker with `action: "start"`.
 * It is a `child_process.fork()` child, so everything here crossed an IPC
 * boundary and is plain JSON.
 */
/**
 * The message of whatever was thrown. `catch` answers `unknown`, and this
 * worker reports every failure it meets to its parent as text.
 */
function messageOf(thrown: unknown): string {
  return thrown instanceof Error ? thrown.message : inspect(thrown);
}

export type IDCardRenewerConfig = {
  nodeIdKey: string;
  refreshDelay?: number;
  refreshMultiplier: number;
  redis?: {
    config: RedisServiceConfig;
    name: string;
  };
};

/**
 * The two commands this worker issues, and nothing else. A real `Redis` service
 * satisfies it structurally; declaring the whole service here would make every
 * test double carry twenty-odd members it never uses, and would hide a widening
 * of what the worker touches.
 */
type IdCardStore = {
  commands: {
    pexpire(key: string, ttl: number): Promise<number>;
    del(key: string): Promise<unknown>;
  };
};

/**
 * Pause between two attempts of a renewal that fails, in ms. While the
 * connection is down an attempt is refused locally, without network traffic.
 */
const RETRY_DELAY = 100;

class IDCardRenewer {
  public redis: IdCardStore | null = null;

  public refreshTimer: NodeJS.Timeout | null = null;

  public nodeIdKey: string | null = null;

  public refreshDelay = 2000;

  /** Same default as `ClusterIdCardHandler`, which is what sends the real one. */
  public refreshMultiplier = 2;

  /** Disposed until `init()` says otherwise. */
  public disposed = true;

  /**
   * When the ID card may expire, on the monotonic clock (`performance.now()`).
   * Counted from the moment the last successful renewal was *sent*: redis
   * counts from the moment it runs the command, so the card never expires
   * before this. Only a successful renewal moves it.
   */
  private leaseDeadline = 0;

  /** A renewal can outlast the interval: the ticks meanwhile are skipped */
  private renewing = false;

  async init(config: IDCardRenewerConfig): Promise<void> {
    if (!this.disposed) {
      return; // Already initialized
    }

    this.disposed = false;
    this.nodeIdKey = config.nodeIdKey;
    this.refreshDelay = config.refreshDelay || 2000;
    this.refreshMultiplier = config.refreshMultiplier;

    /**
     * Since we do not have access to the Kuzzle Context we can't use kuzzle.ask('core:cache:internal:*',...),
     * so we need to have an instance of Redis similar to the one used in the Cache Engine
     */
    try {
      // `redis` is absent when the worker is started without one (the specs do
      // it, and `initRedis` is then expected to reject) — the JS spelled this
      // `config.redis || {}` and read two undefined fields off it.
      const redisConf = config.redis;
      await this.initRedis(redisConf?.config, redisConf?.name);
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error(
        `Failed to connect to redis, could not refresh ID card: ${messageOf(error)}`,
      );
      // `process.send`, not `this.parentPort.postMessage`: this worker is a
      // `child_process.fork()` child and has no `parentPort` — that is the
      // `worker_threads` API, left behind by an earlier implementation, and the
      // property was never assigned anywhere. The one path that exists to say
      // *why* the ID card cannot be renewed used to raise a TypeError instead
      // of sending `{ error }`, so the node was evicted by the `close` handler
      // with a generic reason rather than this one. See TD-63 (#2770).
      process.send?.({
        error: `Failed to connect to redis, could not refresh ID card: ${messageOf(error)}`,
      });
      return;
    }

    // The parent created the card, at a time unknown here: until a first renewal
    // succeeds, allow a single delay rather than the whole lifetime of a card
    this.leaseDeadline = performance.now() + this.refreshDelay;

    /**
     * Early renew, otherwise we need to wait the refreshDelay before the first ID Card renewal
     * which could be enough to make the ID Card expire.
     */
    await this.renewIDCard();
    if (!this.disposed) {
      this.refreshTimer = setInterval(
        this.renewIDCard.bind(this),
        this.refreshDelay,
      );
    }

    // Notify that the worker is running and updating the ID Card
    process.send?.({ initialized: true });
  }

  async initRedis(config?: RedisServiceConfig, name?: string): Promise<void> {
    // Rejecting here is what `init()` above reports: the worker is started
    // without a redis configuration in the specs, and the JS read two fields
    // off a `config.redis || {}` and handed `new Redis(undefined, undefined)`
    // the result.
    if (config === undefined || name === undefined) {
      throw new Error("no redis configuration was sent to the ID card worker");
    }

    const redis = new Redis(config, name);
    await redis.init();
    this.redis = redis;
  }

  async renewIDCard(): Promise<void> {
    if (this.disposed) {
      return; // Do not refresh ID Card when worker has been disposed
    }

    // Both are set by `init()`, which is the only thing that clears
    // `disposed` above — but the timer it starts outlives a failed one.
    if (this.redis === null || this.nodeIdKey === null || this.renewing) {
      return;
    }

    this.renewing = true;

    try {
      await this.renewWithinLease(this.redis, this.nodeIdKey);
    } finally {
      this.renewing = false;
    }
  }

  /**
   * Renews the card, trying again after an error for as long as the card
   * cannot have expired: a redis that restarts or fails over is often back
   * before that (#3281).
   */
  private async renewWithinLease(
    redis: IdCardStore,
    nodeIdKey: string,
  ): Promise<void> {
    const ttl = this.refreshDelay * this.refreshMultiplier;
    let failure: string | null = null;

    while (!this.disposed) {
      const sentAt = performance.now();

      if (sentAt >= this.leaseDeadline) {
        await this.reportFailure(
          failure === null
            ? "Node too slow: ID card expired"
            : `Failed to refresh ID Card: ${failure}`,
        );
        return;
      }

      try {
        // Bounded (#3181): a redis that stops answering without closing the
        // socket leaves the command queued until the OS gives up on the TCP
        // connection, about 10 minutes, while the card expires within seconds.
        // Sequential by design: an attempt follows the failure of the previous
        // prettier-ignore
        const refreshed = await withTimeout( // NOSONAR (S9382)
          redis.commands.pexpire(nodeIdKey, ttl),
          this.timeLeft(),
        );

        // Unable to refresh the key in time before it expires
        // => this node is too slow, we need to remove it from the cluster
        if (refreshed === 0) {
          await this.reportFailure("Node too slow: ID card expired");
          return;
        }

        this.leaseDeadline = sentAt + ttl;

        if (failure !== null) {
          // eslint-disable-next-line no-console
          console.warn("ID card renewed: redis answers again");
        }
        return;
      } catch (error) {
        await this.pauseBeforeRetry(error, failure === null); // NOSONAR (S9382)
        failure = messageOf(error);
      }
    }
  }

  /**
   * Waits before the next attempt, unless the card may already have expired.
   * Only the first failure is logged, not the ones of the attempts after it.
   */
  private async pauseBeforeRetry(
    error: unknown,
    isFirst: boolean,
  ): Promise<void> {
    const timeLeft = this.timeLeft();

    if (timeLeft === 0) {
      return;
    }

    if (isFirst) {
      // eslint-disable-next-line no-console
      console.warn(
        `Failed to refresh ID Card, trying again for ${timeLeft}ms: ${messageOf(error)}`,
      );
    }

    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(RETRY_DELAY, timeLeft)),
    );
  }

  /** How long the card is still sure to exist, in whole ms */
  private timeLeft(): number {
    return Math.max(0, Math.ceil(this.leaseDeadline - performance.now()));
  }

  /**
   * Disposes the worker and tells the parent why, once: the renewals queued
   * behind a stalled redis all fail together, and each report evicts the node
   * again (#3017)
   */
  private async reportFailure(error: string): Promise<void> {
    if (this.disposed) {
      return;
    }

    // Reported before the card is deleted: that takes up to a refresh delay
    // when redis is mute, and the card may already have expired
    const disposal = this.dispose();
    process.send?.({ error });
    await disposal;
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return; // Already disposed
    }

    this.disposed = true;

    clearInterval(this.refreshTimer ?? undefined);
    this.refreshTimer = null;

    // If the worker is disposed before it had time to starts, redis service
    // may not have been initialized
    if (!this.redis || this.nodeIdKey === null) {
      return;
    }

    try {
      // Bounded too: the redis that made a renewal fail is likely still mute
      await withTimeout(
        this.redis.commands.del(this.nodeIdKey),
        this.refreshDelay,
      );
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error(
        `Could not delete key '${this.nodeIdKey}' from redis: ${messageOf(error)}`,
      );
    }
  }
}

const idCardRenewer = new IDCardRenewer();

process.on("message", async (message: JSONObject) => {
  if (message.action === "start") {
    // Simulate basic global Kuzzle Context
    global.kuzzle = { ...message.kuzzle };

    // A deliberately partial logger: this process is a `fork()` child with no
    // Kuzzle instance, and the four console methods are all it needs. The
    // codebase already knows — `redis.ts` branches on `global.kuzzle.log.child`
    // being absent for exactly this case — but the type does not: `log` is
    // declared `Logger`. Assigned through `Object.assign` rather than asserted
    // with a cast, and reported rather than silenced: making the declaration
    // admit a partial logger is a change to a widely-shared type, not part of
    // a conversion.
    Object.assign(global.kuzzle, {
      log: {
        debug: console.debug, // eslint-disable-line no-console
        error: console.error, // eslint-disable-line no-console
        info: console.info, // eslint-disable-line no-console
        warn: console.warn, // eslint-disable-line no-console
      },
    });
    // Should never throw
    // Named field by field rather than passed whole: this crossed an IPC
    // boundary as plain JSON, and listing what is read is what keeps the
    // worker's contract with `idCardHandler.createIdCard()` visible.
    await idCardRenewer.init({
      nodeIdKey: message.nodeIdKey,
      redis: message.redis,
      refreshDelay: message.refreshDelay,
      refreshMultiplier: message.refreshMultiplier,
    });
  } else if (message.action === "dispose") {
    // Should never throw
    await idCardRenewer.dispose();
    process.exit(0);
  }
});

// When the IPC is closed on the main process side
process.on("disconnect", async () => {
  await idCardRenewer.dispose();
  process.exit();
});

export { IDCardRenewer };
