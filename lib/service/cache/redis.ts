/*
 * Kuzzle, a backend software, self-hostable and ready to use
 * to power modern apps
 *
 * Copyright 2015-2022 Kuzzle
 * mailto: support AT kuzzle.io
 * website: http://kuzzle.io
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { inspect } from "node:util";

import Bluebird from "bluebird";
import { cloneDeep } from "lodash";
import type { RedisCommander } from "ioredis";
import IORedis, { Cluster } from "ioredis";

import Service from "../service";
import type { Logger } from "../../kuzzle/Logger";
import * as kerrorLib from "../../kerror";
import "../../types/Global";
import type { InternalCacheConfiguration } from "../../types/config/internalCache/InternalCacheRedisConfiguration";
import type { PublicCacheRedisConfiguration } from "../../types/config/publicCache/PublicCacheRedisConfiguration";

const kerror = kerrorLib.wrap("services", "cache");

type RedisClient = IORedis | Cluster;

/**
 * Built-in Redis command names are only known at runtime (via
 * `getBuiltinCommands()`), so the dispatch table below can't be typed more
 * precisely than "some async function" without hardcoding every command's
 * individual signature.
 */
type DynamicCommand = (...args: unknown[]) => Promise<unknown>;

type RedisServiceConfig =
  InternalCacheConfiguration | PublicCacheRedisConfiguration;

/**
 * ioredis 6 changed three connection defaults. Kuzzle 2 pins them back to
 * what ioredis 5 used, so upgrading the library changes nothing on the wire
 * or in how a lost connection is retried. Anything set in `.kuzzlerc` (or
 * from code) still wins: these are only the fallbacks.
 *
 * - `protocol`: ioredis 6 speaks RESP3 by default; RESP2 is what Kuzzle has
 *   always used, and what Redis servers older than 6 only understand.
 * - `keepAlive`: ioredis 6 enables TCP keep-alive probes after 30s.
 * - `retryStrategy`: ioredis 6 uses an exponential backoff capped at 5s,
 *   plus jitter; ioredis 5 waited 50ms more per attempt, capped at 2s.
 */
const IOREDIS_V5_DEFAULTS = {
  keepAlive: 0,
  protocol: 2,
  retryStrategy: (times: number): number => Math.min(times * 50, 2000),
} as const;

interface RedisInfo {
  memoryPeak: string;
  memoryUsed: string;
  mode: string;
  /** The server answering, from its own report: Redis, or a fork of it */
  server: "redis" | "valkey";
  type: "redis";
  version: string;
}

/**
 * @class Redis
 * @extends Service
 */
class Redis extends Service<RedisServiceConfig, RedisInfo> {
  public connected = false;
  public client: RedisClient | null = null;
  // Populated by setCommands() once the client is built; empty until then,
  // exactly like the plain object this field held before.
  public commands: RedisCommander = {} as RedisCommander;
  public adapterName: string;
  private pingIntervalID: ReturnType<typeof setInterval> | null = null;
  private readonly logger: Logger;

  /**
   * The connected client.
   *
   * `client` is null until `init()` builds it, and every consumer is wired up
   * by `cacheEngine.init()` *after* that — so "not connected" is a programming
   * error, stated once here where it can actually happen, rather than a null
   * check at each call site where it cannot.
   */
  get connectedClient(): RedisClient {
    if (this.client === null) {
      throw kerrorLib.get(
        "core",
        "fatal",
        "assertion_failed",
        `redis adapter "${this.adapterName}" is not connected`,
      );
    }

    return this.client;
  }

  constructor(config: RedisServiceConfig, name: string) {
    super("redis", config);

    this.adapterName = name;

    this.logger = global.kuzzle.log.child // It means we're in the main Kuzzle process
      ? global.kuzzle.log.child("services:cache:redis")
      : global.kuzzle.log;
  }

  /**
   * Initialize the redis client, select the service associated database and
   * flush it to make sure we start from a clean state
   */
  protected _initSequence(): Promise<void> {
    // A copy, so the DNS lookup override below does not leak into the
    // service configuration. `cloneDeep` rather than `structuredClone`: a
    // config set from code may hold functions (e.g. an ioredis
    // `retryStrategy`), which `structuredClone` refuses to copy.
    const config = cloneDeep(this._config); // NOSONAR structuredClone throws on functions, see above

    // Only way to connect to AWS ELastiCache
    // https://github.com/luin/ioredis#special-note-aws-elasticache-clusters-with-tls
    if (config.overrideDnsLookup) {
      config.clusterOptions.dnsLookup = (
        address: string,
        callback: (err: Error | null, address: string) => void,
      ) => callback(null, address);
    }

    // Built into a local and then published: `this.client` is the nullable
    // field the accessor guards, and reading it back seven times here is what
    // made every one of those reads a null check.
    const client = config.nodes
      ? this._buildClusterClient({
          ...config.clusterOptions,
          redisOptions: { ...IOREDIS_V5_DEFAULTS, ...config.options },
        })
      : this._buildClient(config.options ?? {});

    this.client = client;

    client.on("ready", () => {
      this.connected = true;
    });

    client.on("error", (error) => {
      if (this.connected) {
        global.kuzzle.log.error(
          `Redis service seem to be down, see original error for more info:\n${error.message}`,
        );
      }
      this.connected = false;
    });

    this.setCommands();
    // TODO: Remove this when IORedis does support application level pings to keep connection to Azure Redis alive
    if (config.pingKeepAlive && config.pingKeepAlive > 0) {
      this._setupKeepAlive(config.pingKeepAlive);
    }

    return new Bluebird<void>((resolve, reject) => {
      client.once("ready", async () => {
        await client.client(
          "SETNAME",
          `${this.adapterName}/${global.kuzzle.id}`,
        );
        resolve();
      });

      client.once("error", (error) => {
        reject(error);
      });
    });
  }

  /**
   * Setup a ping interval to keep the connection alive
   * Every 60 seconds a ping is sent to Redis
   */
  private _setupKeepAlive(delay: number) {
    this.connectedClient.on("ready", async () => {
      await this._ping();
      this.pingIntervalID = setInterval(this._ping.bind(this), delay);
    });

    this.connectedClient.on("error", () => {
      clearInterval(this.pingIntervalID ?? undefined);
      this.pingIntervalID = null;
    });
  }

  /**
   * Ping Redis
   */
  private async _ping() {
    try {
      await this.connectedClient.ping();
    } catch (error) {
      global.kuzzle.log.error(
        `Failed to PING Redis to keep connection alive:\n${
          error instanceof Error ? error.message : inspect(error)
        }`,
      );
    }
  }

  /**
   * Initializes the Redis commands list, and add transformers when necessary
   */
  setCommands(): void {
    const commandsList = this.connectedClient.getBuiltinCommands();

    // Command names are only known at runtime (from getBuiltinCommands()),
    // so this dispatch table can't be built against RedisCommander's named
    // members directly -- this is the one place that bridges the two. Both
    // this list and RedisCommander are generated from the same upstream
    // ioredis command set, so the cast reflects a real guarantee, not a
    // hand-wave.
    const commands = this.commands as unknown as Record<string, DynamicCommand>;
    const client = this.connectedClient as unknown as Record<
      string,
      DynamicCommand
    >;

    for (const command of commandsList) {
      const implementation = client[command];

      // `getBuiltinCommands()` lists what the client exposes, so the lookup
      // is the same object answering about itself — the indexed read was the
      // only thing the compiler could not follow.
      if (implementation === undefined) {
        continue;
      }

      commands[command] = async (...args: unknown[]) => {
        if (!this.connected) {
          // `not_connected`, with the underscore the code is declared with.
          // `notconnected` matches nothing, so every command issued while
          // the adapter was down raised `core.fatal.unexpected_error`
          // instead of "Unable to connect to the cache server".
          throw kerror.get("not_connected");
        }

        // `Reflect.apply`, not `implementation(...args)`: ioredis' commands
        // live on the `Commander` prototype and read `this.options`, so
        // calling the result of an indexed read drops the receiver and
        // every command throws. This is the bug sprint 5's Build and Run
        // job caught in `funnel.doAction`, reintroduced here by hoisting
        // the lookup out of the call — see `pluginsManager`'s note on the
        // same line.
        try {
          return await Reflect.apply(implementation, client, args);
        } catch (error) {
          throw this._cacheError(error);
        }
      };
    }
  }

  /**
   * Return some basic information about this service
   * @override
   */
  async info(): Promise<RedisInfo> {
    const result = await this.commands.info();
    const arr = result.replaceAll("\r\n", "\n").split("\n");
    const info: Record<string, string> = {};

    for (const rawItem of arr) {
      const item = rawItem.trim();
      if (item.length > 0 && !item.startsWith("#")) {
        const [key, value] = item.split(":");

        // A line with no colon carries no value. It was stored as
        // `info[key] = undefined`, which the five reads below then answered
        // with while claiming `string`.
        if (key !== undefined && value !== undefined) {
          info[key] = value;
        }
      }
    }

    // Valkey reports `redis_version:7.2.4` whatever its own version, for the
    // clients that check it: its version is `valkey_version`. Valkey 9 also
    // renamed `redis_mode` to `server_mode`.
    const isValkey = info.server_name === "valkey";

    return {
      memoryPeak: info.used_memory_peak_human ?? "",
      memoryUsed: info.used_memory_human ?? "",
      mode: info.redis_mode ?? info.server_mode ?? "",
      server: isValkey ? "valkey" : "redis",
      type: "redis",
      version: (isValkey ? info.valkey_version : info.redis_version) ?? "",
    };
  }

  /**
   * Returns all the keys matching a given pattern.
   *
   * /!\ We don't use `keys` to avoid blocking Redis if using a big dataset
   * cf: http://redis.io/commands/keys
   *     and http://redis.io/commands/scan
   */
  async searchKeys(pattern: string): Promise<string[]> {
    const client = this.connectedClient;

    if (client instanceof Cluster) {
      const keys = await Bluebird.map(client.nodes("master"), (node) => {
        return this._searchNodeKeys(node, pattern);
      });

      return [...new Set(keys.flat())];
    }

    return this._searchNodeKeys(client, pattern);
  }

  /**
   * Executes multiple client commands in a single action
   */
  mExecute(
    commands: unknown[][],
  ): Promise<[error: Error | null, result: unknown][] | null> {
    if (!Array.isArray(commands) || commands.length === 0) {
      return Bluebird.resolve([]);
    }

    return this.connectedClient
      .multi(commands as unknown[][])
      .exec()
      .catch((error: unknown) => {
        throw this._cacheError(error);
      });
  }

  private _searchNodeKeys(node: IORedis, pattern: string): Promise<string[]> {
    return new Bluebird((resolve, reject) => {
      let keys: string[] = [];
      const stream = node.scanStream({ match: pattern });

      stream.on("data", (resultKeys: string[]) => {
        keys = keys.concat(resultKeys);
      });

      stream.on("end", () => {
        resolve([...new Set(keys)]);
      });

      // A failed `SCAN` (a `commandTimeout`, a connection lost midway)
      // is an `error` event: unheard, it crashed the process, and the
      // promise never settled
      stream.on("error", (error) => reject(this._cacheError(error)));
    });
  }

  /**
   * ioredis rejects a command its `commandTimeout` (opt-in) expired on with
   * a plain error, which the API answered as a Kuzzle bug (500): it is the
   * cache server not answering (503)
   */
  private _cacheError(error: unknown): unknown {
    if (error instanceof Error && error.message === "Command timed out") {
      // A number from a .kuzzlerc, a string from an environment variable
      const delay = this._config.options?.commandTimeout;

      return kerror.get(
        "timeout",
        typeof delay === "number" || typeof delay === "string" ? delay : "?",
      );
    }

    return error;
  }

  private _buildClient(options: Record<string, unknown>): IORedis {
    return new IORedis({
      ...IOREDIS_V5_DEFAULTS,
      ...this._config.node,
      ...options,
    });
  }

  private _buildClusterClient(options: Record<string, unknown>): Cluster {
    // The caller only reaches here when `nodes` is set; `?? []` is what the
    // Cluster constructor would have been handed otherwise.
    return new Cluster(this._config.nodes ?? [], options);
  }

  /**
   * Convenience method: set a key and its value
   *
   * Options:
   *   - onlyIfExists: if true, set the XX option (not with onlyIfNew)
   *   - onlyIfNew: if true, set the NX option
   *   - ttl: if true, set the PX option
   */
  async store(
    key: string,
    value: string,
    {
      onlyIfExists = false,
      onlyIfNew = false,
      ttl = 0,
    }: { onlyIfExists?: boolean; onlyIfNew?: boolean; ttl?: number } = {},
  ): Promise<boolean> {
    const command: Array<string | number> = [key, value];

    if (onlyIfNew) {
      command.push("NX");
    } else if (onlyIfExists) {
      command.push("XX");
    }

    if (ttl > 0) {
      command.push("PX", ttl);
    }

    // The flag combination is built dynamically above, so it can't match a
    // single RedisCommander.set(...) overload (which expects a fixed
    // positional tuple per combination) -- same escape hatch as setCommands().
    const result = await (this.commands.set as unknown as DynamicCommand)(
      ...command,
    );

    return result === "OK";
  }

  /**
   * Executes a client command
   */
  exec(command: string, ...args: unknown[]): Promise<unknown> {
    // command is an arbitrary name chosen at runtime by this method's own
    // caller (see its ask-handler callers in cacheEngine.js) -- same
    // escape hatch as setCommands().
    const commands = this.commands as unknown as Record<string, DynamicCommand>;
    const implementation = commands[command];

    if (implementation === undefined) {
      throw kerrorLib.get(
        "core",
        "fatal",
        "assertion_failed",
        `redis adapter "${this.adapterName}" has no command "${command}"`,
      );
    }

    // Same reason as `setCommands()`: the receiver goes with the call.
    return Reflect.apply(implementation, commands, args);
  }
}

export = Redis;
