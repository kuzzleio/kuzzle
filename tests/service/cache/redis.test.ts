import { EventEmitter } from "node:events";
import { createServer, type Socket } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import Redis from "../../../lib/service/cache/redis";
import { loadConfig } from "../../../lib/config";
import { invalid } from "../../helpers/invalid";
import { restoreKuzzle, stubKuzzle, stubLogger } from "../../mocks/kuzzle";
import {
  built,
  failNextConnection,
  resetRedisMock,
  type FakeRedis,
} from "../../mocks/redis";

vi.mock("ioredis", async () => {
  const { FakeCluster, FakeRedis } = await import("../../mocks/redis");

  return { Cluster: FakeCluster, default: FakeRedis };
});

/**
 * The factories, the keep-alive and its interval handle are `private` on the
 * subject. The spec drives the client the factories build — not the factories
 * — so the only ones named here are the two the keep-alive tests are about.
 */
type Internals = {
  _ping: () => Promise<void>;
  _setupKeepAlive: (delay: number) => void;
  pingIntervalID: ReturnType<typeof setInterval> | null;
};

const internalsOf = (redis: Redis) => invalid<Internals>(redis);

/** The client the subject built, as the fake it really is. */
const clientOf = (redis: Redis) => invalid<FakeRedis>(redis.client);

describe("#service/cache/Redis", () => {
  let redis: Redis;
  let config: Record<string, unknown>;
  let logger: ReturnType<typeof stubLogger>;

  beforeEach(() => {
    resetRedisMock();

    logger = stubLogger();

    stubKuzzle({
      config: JSON.parse(JSON.stringify(loadConfig())),
      id: "knode-test",
      log: logger,
    });

    config = {
      node: { host: "redis", port: 6379 },
      pingKeepAlive: 60000,
    };

    redis = new Redis(invalid(config), "internalCache");
  });

  afterEach(() => {
    restoreKuzzle();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe("#init", () => {
    it("should connect a client and name it after the adapter", async () => {
      await redis.init();

      expect(redis.client).toBe(built[0]);
      /* ⚠️ The Mocha spec called `new Redis(config)` — one argument where the
       * signature takes two — so `adapterName` was `undefined` throughout it
       * and this line went unasserted. It is how a Redis server reports which
       * Kuzzle adapter holds a connection. */
      expect(clientOf(redis).client).toHaveBeenCalledWith(
        "SETNAME",
        "internalCache/knode-test",
      );
      expect(clientOf(redis).select).not.toHaveBeenCalled();
    });

    it("should reject if unable to connect", async () => {
      const error = new Error("connection error");

      failNextConnection(error);

      await expect(
        new Redis(invalid(config), "internalCache").init(),
      ).rejects.toBe(error);
    });

    it("should build a single client when one node is configured", async () => {
      await redis.init();

      expect(built).toHaveLength(1);
      expect(clientOf(redis).options).toMatchObject({
        host: "redis",
        port: 6379,
      });
    });

    it("should pass the redis options to a single client", async () => {
      config.options = { password: "bar", username: "foo" };
      redis = new Redis(invalid(config), "internalCache");

      await redis.init();

      expect(clientOf(redis).options).toMatchObject({
        password: "bar",
        username: "foo",
      });
    });

    it("should build a cluster client when several nodes are configured", async () => {
      config = { nodes: [{ host: "foobar", port: 6379 }] };
      redis = new Redis(invalid(config), "internalCache");

      await redis.init();

      expect(invalid<{ nodeList: unknown[] }>(redis.client).nodeList).toEqual([
        { host: "foobar", port: 6379 },
      ]);
    });

    it("should pass the redis and cluster options to a cluster client", async () => {
      config = {
        clusterOptions: { enableReadyCheck: false },
        nodes: [{ host: "foobar", port: 6379 }],
        options: { password: "bar", username: "foo" },
      };
      redis = new Redis(invalid(config), "internalCache");

      await redis.init();

      expect(clientOf(redis).options).toMatchObject({
        enableReadyCheck: false,
        redisOptions: { password: "bar", username: "foo" },
      });
    });

    it("should override the DNS lookup of a cluster client when asked to", async () => {
      config = {
        clusterOptions: { enableReadyCheck: true },
        nodes: [{ host: "foobar", port: 6379 }],
        overrideDnsLookup: true,
      };
      redis = new Redis(invalid(config), "internalCache");

      await redis.init();

      const { dnsLookup } = clientOf(redis).options as {
        dnsLookup: (address: string, cb: unknown) => void;
      };

      expect(dnsLookup).toBeTypeOf("function");

      /* What the override is for: answering the address it was given, rather
       * than resolving it — the AWS ElastiCache workaround. */
      const answer = vi.fn();

      dnsLookup("an.address", answer);

      expect(answer).toHaveBeenCalledWith(null, "an.address");
      // The override goes to the client, not into the service configuration.
      expect(config.clusterOptions).toEqual({ enableReadyCheck: true });
    });

    it("should hand the client a function set in the options from code", async () => {
      const retryStrategy = () => 1000;

      config.options = { retryStrategy };
      redis = new Redis(invalid(config), "internalCache");

      await redis.init();

      expect(clientOf(redis).options).toMatchObject({ retryStrategy });
    });

    /* ioredis 6 moved to RESP3, TCP keep-alive after 30s and an exponential
     * reconnection backoff. Kuzzle 2 keeps ioredis 5's behaviour unless the
     * configuration says otherwise. */
    it("should default a single client to ioredis 5's connection settings", async () => {
      await redis.init();

      const { keepAlive, protocol, retryStrategy } = clientOf(redis)
        .options as {
        keepAlive: number;
        protocol: number;
        retryStrategy: (times: number) => number;
      };

      expect(protocol).toBe(2);
      expect(keepAlive).toBe(0);
      expect([1, 2, 10, 40, 41, 1000].map(retryStrategy)).toEqual([
        50, 100, 500, 2000, 2000, 2000,
      ]);
    });

    it("should default the nodes of a cluster client to ioredis 5's connection settings", async () => {
      config = { nodes: [{ host: "foobar", port: 6379 }] };
      redis = new Redis(invalid(config), "internalCache");

      await redis.init();

      expect(clientOf(redis).options).toMatchObject({
        redisOptions: { keepAlive: 0, protocol: 2 },
      });
    });

    it("should let the configuration override ioredis 5's connection settings", async () => {
      config.options = { keepAlive: 30000, protocol: 3 };
      redis = new Redis(invalid(config), "internalCache");

      await redis.init();

      expect(clientOf(redis).options).toMatchObject({
        keepAlive: 30000,
        protocol: 3,
      });

      config = {
        nodes: [{ host: "foobar", port: 6379 }],
        options: { protocol: 3 },
      };
      redis = new Redis(invalid(config), "internalCache");

      await redis.init();

      expect(clientOf(redis).options).toMatchObject({
        redisOptions: { keepAlive: 0, protocol: 3 },
      });
    });
  });

  describe("#_setupKeepAlive", () => {
    it("should ping on connection and then on an interval", async () => {
      const ping = vi
        .spyOn(internalsOf(redis), "_ping")
        .mockResolvedValue(undefined);

      expect(internalsOf(redis).pingIntervalID).toBeNull();

      await redis.init();

      expect(ping).toHaveBeenCalledTimes(1);
      expect(internalsOf(redis).pingIntervalID).not.toBeNull();
    });

    it("should clear the interval when the connection errors", async () => {
      await redis.init();

      expect(internalsOf(redis).pingIntervalID).not.toBeNull();

      clientOf(redis).emit("error", new Error("foobar"));

      expect(internalsOf(redis).pingIntervalID).toBeNull();
    });

    it("should not set up a keep alive when the delay is not configured", async () => {
      config.pingKeepAlive = 0;
      redis = new Redis(invalid(config), "internalCache");

      await redis.init();

      expect(internalsOf(redis).pingIntervalID).toBeNull();
    });
  });

  describe("#_ping", () => {
    it("should ping the client", async () => {
      await redis.init();

      await internalsOf(redis)._ping();

      expect(clientOf(redis).ping).toHaveBeenCalled();
    });

    /* A failed keep-alive must not reject: it runs from a `setInterval`, where
     * nothing would catch it. The Mocha spec asserted the happy half only. */
    it("should log a failed ping rather than throw", async () => {
      await redis.init();

      invalid<{ ping: ReturnType<typeof vi.fn> }>(redis.client).ping = vi
        .fn()
        .mockRejectedValue(new Error("no pong"));

      await expect(internalsOf(redis)._ping()).resolves.toBeUndefined();

      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining("no pong"),
      );
    });
  });

  describe("#searchKeys", () => {
    it("should list the keys matching a pattern", async () => {
      await redis.init();

      await expect(redis.searchKeys("s*")).resolves.toEqual([
        "s0",
        "s1",
        "s2",
        "s3",
        "s4",
        "s5",
        "s6",
        "s7",
        "s8",
        "s9",
      ]);
    });

    /**
     * ⚠️ Never reached before: `searchKeys` scans every master of a cluster and
     * merges the results, and the branch is chosen by `instanceof Cluster` —
     * which the Mocha spec's stand-in client was not.
     */
    it("should scan every master of a cluster and merge their keys", async () => {
      config = { nodes: [{ host: "foobar", port: 6379 }] };
      redis = new Redis(invalid(config), "internalCache");

      await redis.init();

      await expect(redis.searchKeys("s*")).resolves.toEqual([
        "s0",
        "s1",
        "s2",
        "s3",
        "s4",
        "s5",
        "s6",
        "s7",
        "s8",
        "s9",
      ]);
    });

    it("should reject when the scan fails, instead of crashing the process", async () => {
      await redis.init();

      clientOf(redis).scanStream = () => {
        const stream = new EventEmitter();
        setTimeout(() => stream.emit("error", new Error("Command timed out")));
        return stream;
      };

      await expect(redis.searchKeys("s*")).rejects.toMatchObject({
        id: "services.cache.timeout",
        status: 503,
      });
    });

    /**
     * The documented way to stop requests from hanging on a redis that no
     * longer answers: ioredis' `commandTimeout`, passed through `options`.
     * A real client, against a server that accepts and never answers.
     */
    it("should reject once commandTimeout expires against a mute redis", async () => {
      const { default: RealRedis } =
        await vi.importActual<typeof import("ioredis")>("ioredis");
      const sockets: Socket[] = [];
      const server = createServer((socket) => sockets.push(socket));
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const address = server.address();
      const client = new RealRedis({
        commandTimeout: 200,
        enableReadyCheck: false,
        host: "127.0.0.1",
        port: typeof address === "object" && address ? address.port : 0,
      });

      redis = new Redis(
        invalid({ ...config, options: { commandTimeout: 200 } }),
        "internalCache",
      );

      try {
        const internals = invalid<{
          _searchNodeKeys: (
            node: unknown,
            pattern: string,
          ) => Promise<string[]>;
        }>(redis);

        await expect(
          internals._searchNodeKeys(client, "s*"),
        ).rejects.toMatchObject({
          id: "services.cache.timeout",
          message: "The cache server did not answer within 200ms.",
        });
      } finally {
        client.disconnect();
        for (const socket of sockets) {
          socket.destroy();
        }
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  describe("#mExecute", () => {
    it("should execute the commands in a single transaction", async () => {
      await redis.init();

      const commands = [
        ["set", "a", 1],
        ["get", "a"],
        ["del", "a"],
      ];
      const answers = [
        [null, "OK"],
        [null, "1"],
        [null, 1],
      ];

      invalid<{ multi: ReturnType<typeof vi.fn> }>(redis.client).multi = vi
        .fn()
        /* `exec()` answers a promise — the Mocha fixture returned the array
         * itself, which `mExecute`'s signature says it never does. */
        .mockReturnValue({ exec: async () => answers });

      await expect(redis.mExecute(commands)).resolves.toEqual(answers);

      expect(clientOf(redis).multi).toHaveBeenCalledWith(commands);
    });

    it("should answer a commandTimeout as the cache not answering", async () => {
      await redis.init();

      invalid<{ multi: ReturnType<typeof vi.fn> }>(redis.client).multi = vi
        .fn()
        .mockReturnValue({
          exec: async () => {
            throw new Error("Command timed out");
          },
        });

      await expect(redis.mExecute([["get", "a"]])).rejects.toMatchObject({
        id: "services.cache.timeout",
      });
    });

    it("should do nothing when handed no command at all", async () => {
      await expect(redis.mExecute([])).resolves.toEqual([]);
    });
  });

  describe("#info", () => {
    it("should answer the subset of the server report Kuzzle exposes", async () => {
      await redis.init();

      invalid<{ info: ReturnType<typeof vi.fn> }>(redis.commands).info = vi
        .fn()
        .mockResolvedValue(
          [
            "# Server",
            "redis_version:3.0.7",
            "redis_mode:standalone",
            "config_file:",
            "",
            "# Memory",
            "used_memory_human:919.52K",
            "used_memory_peak_human:19.33M",
            "",
            "# Keyspace",
            "db1:keys=5,expires=5,avg_ttl=3584283",
          ].join("\r\n"),
        );

      await expect(redis.info()).resolves.toEqual({
        memoryPeak: "19.33M",
        memoryUsed: "919.52K",
        mode: "standalone",
        server: "redis",
        type: "redis",
        version: "3.0.7",
      });
    });

    // Valkey 9.1.3's own report: `redis_version` is the Redis version it
    // announces for compatibility, and `redis_mode` is now `server_mode`.
    it("should answer Valkey's own version and mode", async () => {
      await redis.init();

      invalid<{ info: ReturnType<typeof vi.fn> }>(redis.commands).info = vi
        .fn()
        .mockResolvedValue(
          [
            "# Server",
            "redis_version:7.2.4",
            "server_name:valkey",
            "valkey_version:9.1.3",
            "server_mode:standalone",
            "",
            "# Memory",
            "used_memory_human:1.02M",
            "used_memory_peak_human:1.20M",
          ].join("\r\n"),
        );

      await expect(redis.info()).resolves.toEqual({
        memoryPeak: "1.20M",
        memoryUsed: "1.02M",
        mode: "standalone",
        server: "valkey",
        type: "redis",
        version: "9.1.3",
      });
    });

    it("should answer the mode of a Valkey 7.2 server, still named redis_mode", async () => {
      await redis.init();

      invalid<{ info: ReturnType<typeof vi.fn> }>(redis.commands).info = vi
        .fn()
        .mockResolvedValue(
          [
            "redis_version:7.2.4",
            "server_name:valkey",
            "valkey_version:7.2.15",
            "redis_mode:cluster",
          ].join("\r\n"),
        );

      await expect(redis.info()).resolves.toMatchObject({
        mode: "cluster",
        server: "valkey",
        version: "7.2.15",
      });
    });
  });

  describe("#store", () => {
    beforeEach(async () => {
      await redis.init();

      invalid<{ set: ReturnType<typeof vi.fn> }>(redis.commands).set = vi
        .fn()
        .mockResolvedValue("OK");
    });

    const set = () =>
      invalid<{ set: ReturnType<typeof vi.fn> }>(redis.commands).set;

    it("should create a key/value pair with default options", async () => {
      await expect(redis.store("foo", "bar")).resolves.toBe(true);

      expect(set()).toHaveBeenCalledWith("foo", "bar");
    });

    it('should send an NX option if the "onlyIfNew" option is set', async () => {
      await redis.store("foo", "bar", { onlyIfNew: true });

      expect(set()).toHaveBeenCalledWith("foo", "bar", "NX");
    });

    it('should send an XX option if the "onlyIfExists" option is set', async () => {
      await redis.store("foo", "bar", { onlyIfExists: true, ttl: 456 });

      expect(set()).toHaveBeenCalledWith("foo", "bar", "XX", "PX", 456);
    });

    it('should send a PX option if the "ttl" option is set', async () => {
      await redis.store("foo", "bar", { ttl: 123 });

      expect(set()).toHaveBeenCalledWith("foo", "bar", "PX", 123);
    });

    it("should mix NX and PX options if needed", async () => {
      await redis.store("foo", "bar", { onlyIfNew: true, ttl: 456 });

      expect(set()).toHaveBeenCalledWith("foo", "bar", "NX", "PX", 456);
    });

    /* `store` answers whether the key was written, and `SET … NX` on an
     * existing key answers `null`. Nothing asserted the false half. */
    it("should answer false when the server declined the write", async () => {
      set().mockResolvedValue(null);

      await expect(
        redis.store("foo", "bar", { onlyIfNew: true }),
      ).resolves.toBe(false);
    });
  });

  describe("#exec", () => {
    beforeEach(() => redis.init());

    it("should execute a command by name", async () => {
      await expect(redis.exec("get", "foo")).resolves.toBeUndefined();

      expect(clientOf(redis).get).toHaveBeenCalledWith("foo");
    });

    /**
     * ioredis' opt-in `commandTimeout` rejects with a plain error, which the
     * API answered as a Kuzzle bug (`core.fatal.unexpected_error`, 500)
     */
    it("should answer a commandTimeout as the cache not answering (503)", async () => {
      invalid<{ get: ReturnType<typeof vi.fn> }>(
        redis.client,
      ).get.mockRejectedValueOnce(new Error("Command timed out"));

      await expect(redis.exec("get", "foo")).rejects.toMatchObject({
        id: "services.cache.timeout",
        status: 503,
      });
    });

    it("should let any other command error through", async () => {
      const error = new Error("WRONGTYPE");
      invalid<{ get: ReturnType<typeof vi.fn> }>(
        redis.client,
      ).get.mockRejectedValueOnce(error);

      await expect(redis.exec("get", "foo")).rejects.toBe(error);
    });

    it("should reject a command the client does not have", () => {
      expect(() => redis.exec("nosuchcommand")).toThrow(
        /has no command "nosuchcommand"/,
      );
    });

    /**
     * The guard `setCommands()` wires around every command, and the reason its
     * error code is spelled `not_connected`: a command issued while the
     * adapter is down must say the cache is unreachable, not raise an
     * unexpected error.
     */
    it("should reject any command while the adapter is disconnected", async () => {
      redis.connected = false;

      await expect(redis.exec("get", "foo")).rejects.toMatchObject({
        id: "services.cache.not_connected",
      });
    });
  });

  describe("#connectedClient", () => {
    it("should refuse to answer a client before init()", async () => {
      await expect(redis.searchKeys("s*")).rejects.toMatchObject({
        id: "core.fatal.assertion_failed",
        message: expect.stringContaining(
          'redis adapter "internalCache" is not connected',
        ),
      });
    });
  });
});
