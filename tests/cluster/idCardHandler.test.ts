import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ClusterIdCardHandler,
  getIdCards,
  IdCard,
} from "../../lib/cluster/idCardHandler";
import { invalid } from "../helpers/invalid";
import { restoreKuzzle, stubAsk, stubKuzzle } from "../mocks/kuzzle";

/** The forked worker, as the handler uses it: an emitter with `send`. */
class WorkerStub extends EventEmitter {
  send = vi.fn();
  connected = true;
  killed = false;
  channel = {};

  constructor(readonly path: string) {
    super();
  }
}

/**
 * The handler keeps everything but `idCard` and `nodeId` `private`, and the
 * behaviours under test are about that state: which worker was forked, whether
 * the refresh timer is still armed, whether the card was disposed. Named once
 * here rather than cast at twenty call sites.
 */
type Internals = {
  constructWorker: (path: string) => WorkerStub;
  disposed: boolean;
  logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };
  nodeIdKey: string | null;
  refreshDelay: number;
  refreshTimer: NodeJS.Timeout | null;
  refreshWorker: WorkerStub | null;
  retryingSave: boolean;
  save: (options?: { creation?: boolean }) => Promise<boolean>;
  startTemporaryRefresh: (worker: WorkerStub) => void;
};

describe("#cluster/ClusterIdCardHandler", () => {
  const ip = "192.168.42.42";
  const refreshDelay = 20;

  let handler: ClusterIdCardHandler;
  let internals: Internals;
  let evictSelf: ReturnType<typeof vi.fn>;
  let bus: ReturnType<typeof stubAsk>;
  let reserved: boolean[];
  let cardsIndex: string[];
  let cards: (string | null)[];

  beforeEach(() => {
    evictSelf = vi.fn();
    reserved = [];
    cardsIndex = [];
    cards = [];

    bus = stubAsk((event: string, ...args: unknown[]) => {
      switch (event) {
        case "core:cache:internal:store":
          return reserved.length > 0 ? reserved.shift() : true;
        case "core:cache:internal:pexpire":
          return 1;
        case "core:cache:internal:del":
          return 1;
        case "core:cache:internal:mget":
          return cards;
        case "core:cache:internal:execute":
          return args[0] === "smembers" ? cardsIndex : 1;
        default:
          throw new Error(`unexpected ask("${event}")`);
      }
    });

    stubKuzzle({ ask: bus.ask, onAsk: bus.onAsk });

    handler = new ClusterIdCardHandler(
      invalid<ConstructorParameters<typeof ClusterIdCardHandler>[0]>({
        evictSelf,
        heartbeatDelay: refreshDelay,
        ip,
      }),
    );
    internals = handler as unknown as Internals;

    /* Never fork a real worker from a unit spec. */
    internals.constructWorker = (path: string) => new WorkerStub(path);
  });

  afterEach(() => {
    if (internals.refreshTimer) {
      clearInterval(internals.refreshTimer);
    }

    // `Reflect.deleteProperty`, not `delete`: `nodeId` is declared
    // non-optional on the global (lib/types/Global.ts), which is right for
    // every reader — the teardown is the one place that unsets it.
    Reflect.deleteProperty(global, "nodeId");
    vi.restoreAllMocks();
    restoreKuzzle();
  });

  /** `global.nodeId` is a getter installed by Backend; tests own it here. */
  const setGlobalNodeId = (value: string) => {
    Object.defineProperty(global, "nodeId", {
      configurable: true,
      value,
      writable: true,
    });
  };

  describe("#startTemporaryRefresh", () => {
    beforeEach(() => {
      internals.refreshDelay = 1;
      invalid<ReturnType<typeof vi.fn>>(
        vi.spyOn(handler, "save" as never),
      ).mockResolvedValue(true);
    });

    it("should refresh the ID card on a timer until the worker has started", async () => {
      const worker = new WorkerStub("some/path");

      internals.startTemporaryRefresh(worker);

      await vi.waitFor(() => expect(internals.save).toHaveBeenCalled());
    });

    it("should stop the timer when the worker has started", () => {
      const worker = new WorkerStub("some/path");

      internals.startTemporaryRefresh(worker);
      worker.emit("message", { initialized: true });

      expect(internals.refreshTimer).toBeNull();
    });
  });

  describe("#createIdCard", () => {
    beforeEach(() => {
      vi.spyOn(
        handler as unknown as { startTemporaryRefresh: () => void },
        "startTemporaryRefresh",
      ).mockImplementation(() => {});
    });

    it("should fork a worker file that exists on disk", async () => {
      let forkedPath: string | null = null;

      internals.constructWorker = (path: string) => {
        forkedPath = path;
        return new WorkerStub(path);
      };

      await handler.createIdCard();

      /*
       * This suite runs from source, where the worker is a `.ts` — so unlike
       * its Mocha original (which ran from `dist/`, where everything is a
       * `.js`) it does cover the extension the regression was about: the path
       * was a hard-coded `.js` while the module around it is a `.ts`. See
       * TD-59 / the note in the subject.
       */
      expect(forkedPath).not.toBeNull();
      expect(existsSync(forkedPath as unknown as string)).toBe(true);
    });

    it("should adopt global.nodeId, so a cluster log line names a known process", async () => {
      setGlobalNodeId("knode-wiry-cat-69101");

      await handler.createIdCard();

      expect(handler.nodeId).toBe("knode-wiry-cat-69101");
      expect(internals.nodeIdKey).toBe("{cluster/node}/knode-wiry-cat-69101");
    });

    it("should draw a fresh name when that id is already reserved", async () => {
      setGlobalNodeId("knode-wiry-cat-69101");
      reserved = [false, true];

      await handler.createIdCard();

      expect(handler.nodeId).not.toBe("knode-wiry-cat-69101");
      expect(handler.nodeId).toMatch(/^knode-/);
    });

    it("should draw a name when there is no global.nodeId", async () => {
      await handler.createIdCard();

      expect(handler.nodeId).toMatch(/^knode-/);
    });

    it("should store the card in Redis and add it to the index", async () => {
      await handler.createIdCard();

      expect(handler.idCard).toMatchObject({
        id: handler.nodeId,
        ip: "192.168.42.42",
      });
      expect(handler.idCard?.birthdate).toBeCloseTo(Date.now(), -2);
      expect(bus.ask).toHaveBeenCalledWith(
        "core:cache:internal:store",
        `{cluster/node}/${handler.nodeId}`,
        JSON.stringify(handler.idCard?.serialize()),
        { onlyIfExists: false, onlyIfNew: true, ttl: refreshDelay * 2 },
      );
      expect(bus.ask).toHaveBeenCalledWith(
        "core:cache:internal:execute",
        "sadd",
        "{cluster/node}/id-cards-index",
        `{cluster/node}/${handler.nodeId}`,
      );
    });

    it("should retry under another key on a collision", async () => {
      reserved = [false, true];

      await handler.createIdCard();

      const stores = bus.ask.mock.calls.filter(
        ([event]) => event === "core:cache:internal:store",
      );

      expect(stores).toHaveLength(2);
      expect(stores[0]?.[1]).not.toBe(stores[1]?.[1]);
    });

    it("should evict the node when the refresh worker reports an error", async () => {
      await handler.createIdCard();

      expect(internals.refreshWorker).not.toBeNull();
      internals.refreshWorker?.emit("message", { error: "foo bar" });

      expect(evictSelf).toHaveBeenCalledOnce();
      expect(evictSelf).toHaveBeenCalledWith("foo bar");
    });

    it("should evict the node when the refresh worker closes unexpectedly", async () => {
      await handler.createIdCard();

      internals.refreshWorker?.emit("close");

      expect(evictSelf).toHaveBeenCalledWith(
        "ID Card renewer worker closed unexpectedly",
      );
      expect(internals.disposed).toBe(true);
    });

    /* A built-in node writes the card it wrote before the drivers, which is
     * also what a node of an older Kuzzle reads. */
    it("should leave the storage driver out of a built-in node's card", async () => {
      await handler.createIdCard();

      const [, , stored] = bus.ask.mock.calls.find(
        ([event]) => event === "core:cache:internal:store",
      )!;

      expect(JSON.parse(stored as string)).not.toHaveProperty("storageDriver");
    });

    const handlerRunning = (driver: {
      storageDriver?: string;
      builtInStorageDriver?: string;
    }) => {
      handler = new ClusterIdCardHandler(
        invalid<ConstructorParameters<typeof ClusterIdCardHandler>[0]>({
          evictSelf,
          heartbeatDelay: refreshDelay,
          ip,
          ...driver,
        }),
      );
      internals = handler as unknown as Internals;
      internals.constructWorker = (path: string) => new WorkerStub(path);
      vi.spyOn(
        handler as unknown as { startTemporaryRefresh: () => void },
        "startTemporaryRefresh",
      ).mockImplementation(() => {});
    };

    it("should write the node's external storage driver in its card", async () => {
      handlerRunning({ storageDriver: "kuzzle-storage-es-9@1.0.0" });

      await handler.createIdCard();

      expect(handler.idCard?.serialize()).toEqual(
        expect.objectContaining({
          storageDriver: "kuzzle-storage-es-9@1.0.0",
        }),
      );
      expect(handler.idCard?.serialize()).not.toHaveProperty(
        "builtInStorageDriver",
      );
    });

    /* Its own field: a 2.61.0-beta node compares `storageDriver` only, and
     * must keep reading this card as a built-in node's. */
    it("should write the node's built-in storage driver in a field of its own", async () => {
      handlerRunning({ builtInStorageDriver: "kuzzle-storage-es-8" });

      await handler.createIdCard();

      const serialized = handler.idCard?.serialize();

      expect(serialized).toMatchObject({
        builtInStorageDriver: "kuzzle-storage-es-8",
      });
      expect(serialized).not.toHaveProperty("storageDriver");
    });

    /* A renewal racing the disposal finds the card it renews deleted. */
    it("should not evict the node for an error reported once disposed", async () => {
      await handler.createIdCard();
      await handler.dispose();

      internals.refreshWorker?.emit("message", {
        error: "Node too slow: ID card expired",
      });

      expect(evictSelf).not.toHaveBeenCalled();
    });
  });

  describe("#dispose", () => {
    it("should tell the refresh worker to dispose", async () => {
      const worker = new WorkerStub("some/path");
      internals.refreshWorker = worker;

      await handler.dispose();

      expect(worker.send).toHaveBeenCalledWith({ action: "dispose" });
      expect(internals.disposed).toBe(true);
    });

    it("should still dispose when the worker died before being notified", async () => {
      // A killed worker whose channel is not torn down yet still looks alive
      // from here, and `send` throws instead of reporting it.
      const worker = new WorkerStub("some/path");
      worker.send.mockImplementation(() => {
        throw new Error("channel closed");
      });
      internals.refreshWorker = worker;

      await handler.dispose();

      expect(worker.send).toHaveBeenCalledOnce();
      expect(internals.disposed).toBe(true);
    });

    /* The worker deletes it too, but the process usually exits before it
     * does: a node restarted on this IP then found a "duplicate". */
    it("should delete its ID card and remove it from the index", async () => {
      await handler.createIdCard();
      const key = `{cluster/node}/${handler.nodeId}`;

      await handler.dispose();

      expect(bus.ask).toHaveBeenCalledWith("core:cache:internal:del", key);
      expect(bus.ask).toHaveBeenCalledWith(
        "core:cache:internal:execute",
        "srem",
        "{cluster/node}/id-cards-index",
        key,
      );
    });

    it("should stop refreshing the card before the worker has started", async () => {
      await handler.createIdCard();
      expect(internals.refreshTimer).not.toBeNull();

      await handler.dispose();

      expect(internals.refreshTimer).toBeNull();
    });

    it("should only warn when the card cannot be deleted: it expires anyway", async () => {
      await handler.createIdCard();
      bus.ask.mockImplementation(async (event: string) => {
        if (event === "core:cache:internal:del") {
          throw new Error("redis is gone");
        }
      });

      await expect(handler.dispose()).resolves.toBeUndefined();

      expect(internals.logger.warn).toHaveBeenCalledWith(
        `Could not delete the ID card {cluster/node}/${handler.nodeId}: it expires in ${refreshDelay * 2}ms (redis is gone)`,
      );
    });

    /* #3181: on the shutdown a failed renewal starts, redis is likely mute,
     * and the delete stalled until the 30s failure watchdog killed the node. */
    it("should give up on the delete after one refresh delay when redis does not answer", async () => {
      await handler.createIdCard();
      vi.useFakeTimers();

      try {
        bus.ask.mockImplementation((event: string) =>
          event === "core:cache:internal:del"
            ? new Promise(() => {})
            : Promise.resolve(),
        );

        const disposal = handler.dispose();
        await vi.advanceTimersByTimeAsync(refreshDelay);

        await expect(disposal).resolves.toBeUndefined();
        expect(internals.logger.warn).toHaveBeenCalledWith(
          `Could not delete the ID card {cluster/node}/${handler.nodeId}: it expires in ${refreshDelay * 2}ms (timeout)`,
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("should have nothing to delete before the card was created", async () => {
      await handler.dispose();

      expect(bus.ask).not.toHaveBeenCalled();
    });
  });

  describe("IdCard", () => {
    const fields = { birthdate: 1, id: "id1", ip: "ip1", topology: ["id2"] };

    it("should round-trip the storage driver", () => {
      const card = new IdCard({ ...fields, storageDriver: "driver@1.0.0" });

      expect(IdCard.unserialize(card.serialize())).toEqual(card);
      expect(card.serialize().storageDriver).toBe("driver@1.0.0");
    });

    it("should round-trip the built-in storage driver", () => {
      const card = new IdCard({
        ...fields,
        builtInStorageDriver: "kuzzle-storage-es-7",
      });

      expect(IdCard.unserialize(card.serialize())).toEqual(card);
      expect(card.serialize().builtInStorageDriver).toBe("kuzzle-storage-es-7");
    });

    it("should read a card without a storage driver as an older node's", () => {
      const card = IdCard.unserialize(fields);

      expect(card.storageDriver).toBeUndefined();
      expect(card.builtInStorageDriver).toBeUndefined();
      expect(card.serialize()).toEqual(fields);
    });
  });

  describe("#getRemoteIdCards", () => {
    it("should return the other nodes' id cards, and drop the stale keys", async () => {
      const idCard2 = new IdCard({
        id: "id2",
        ip: "ip2",
        birthdate: 1002,
        topology: [],
      });
      const idCard3 = new IdCard({
        id: "id3",
        ip: "ip3",
        birthdate: 1003,
        topology: [],
      });

      handler.idCard = new IdCard({
        id: "id1",
        ip: "ip1",
        birthdate: 1001,
        topology: [],
      });
      internals.nodeIdKey = "redis/id1";
      cardsIndex = ["redis/id1", "redis/id2", "redis/id3", "redis/id4"];
      cards = [
        JSON.stringify(idCard2.serialize()),
        JSON.stringify(idCard3.serialize()),
        null,
      ];

      const remoteCards = await handler.getRemoteIdCards();

      expect(bus.ask).toHaveBeenCalledWith(
        "core:cache:internal:execute",
        "smembers",
        "{cluster/node}/id-cards-index",
      );
      expect(bus.ask).toHaveBeenCalledWith("core:cache:internal:mget", [
        "redis/id2",
        "redis/id3",
        "redis/id4",
      ]);
      // The key with no card behind it is removed from the index.
      expect(bus.ask).toHaveBeenCalledWith(
        "core:cache:internal:execute",
        "srem",
        "{cluster/node}/id-cards-index",
        "redis/id4",
      );
      expect(remoteCards).toEqual([idCard2, idCard3]);
    });

    /* A starting node reads them before it has a card of its own. */
    it("should return every card to a node with no card yet", async () => {
      const idCard2 = new IdCard({
        id: "id2",
        ip: "ip2",
        birthdate: 1002,
        topology: [],
      });
      cardsIndex = ["redis/id2"];
      cards = [JSON.stringify(idCard2.serialize())];

      await expect(getIdCards(null)).resolves.toEqual([idCard2]);
    });
  });

  describe("#addNode / #removeNode", () => {
    let save: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      save = invalid<ReturnType<typeof vi.fn>>(
        vi.spyOn(handler, "save" as never),
      );
      save.mockResolvedValue(true);
      handler.idCard = new IdCard({
        id: "id1",
        ip: "ip1",
        birthdate: 1001,
        topology: [],
      });
    });

    it("should add an unknown node to the topology and save the card", async () => {
      await handler.addNode("remoteNodeId");

      expect(handler.idCard?.topology.has("remoteNodeId")).toBe(true);
      expect(save).toHaveBeenCalled();
    });

    it("should not save when the node is already known", async () => {
      handler.idCard?.topology.add("remoteNodeId");

      await handler.addNode("remoteNodeId");

      expect(save).not.toHaveBeenCalled();
    });

    it("should not add a node once the card is disposed", async () => {
      internals.disposed = true;

      await handler.addNode("remoteNodeId");

      expect(save).not.toHaveBeenCalled();
    });

    it("should remove a known node from the topology and save the card", async () => {
      handler.idCard?.topology.add("remoteNodeId");

      await handler.removeNode("remoteNodeId");

      expect(handler.idCard?.topology.has("remoteNodeId")).toBe(false);
      expect(save).toHaveBeenCalled();
    });

    it("should not save when the node was not in the topology", async () => {
      await handler.removeNode("remoteNodeId");

      expect(save).not.toHaveBeenCalled();
    });

    it("should not remove a node once the card is disposed", async () => {
      internals.disposed = true;

      await handler.removeNode("remoteNodeId");

      expect(save).not.toHaveBeenCalled();
    });
  });

  /* #3288: the rejection of this save made every node leave, one after the
   * other, a cluster whose redis was interrupted. */
  describe("#saveTopology", () => {
    const retryDelay = 100;
    let store: ReturnType<typeof vi.fn<() => Promise<boolean>>>;

    const topologies = () =>
      bus.ask.mock.calls
        .filter(([event]) => event === "core:cache:internal:store")
        .map(([, , card]) => JSON.parse(card as string).topology);

    beforeEach(() => {
      vi.useFakeTimers();

      store = vi.fn(async () => true);
      bus.ask.mockImplementation(async (event: string) =>
        event === "core:cache:internal:store" ? store() : 1,
      );
      internals.nodeIdKey = "{cluster/node}/id1";
      handler.idCard = new IdCard({
        birthdate: 1001,
        id: "id1",
        ip: "ip1",
        topology: ["id2", "id3"],
      });
    });

    afterEach(async () => {
      await handler.dispose();
      vi.useRealTimers();
    });

    it("should only write over an existing card", async () => {
      await handler.removeNode("id2");

      expect(bus.ask).toHaveBeenCalledExactlyOnceWith(
        "core:cache:internal:store",
        "{cluster/node}/id1",
        JSON.stringify(handler.idCard?.serialize()),
        { onlyIfExists: true, onlyIfNew: false, ttl: refreshDelay * 2 },
      );
    });

    it("should not try again when the card does not exist anymore", async () => {
      store.mockResolvedValue(false);

      await handler.removeNode("id2");
      await vi.advanceTimersByTimeAsync(retryDelay * 5);

      expect(store).toHaveBeenCalledOnce();
    });

    it.each([
      ["removed", () => handler.removeNode("id2"), ["id3"]],
      ["added", () => handler.addNode("id4"), ["id2", "id3", "id4"]],
    ])(
      "should save the topology once redis answers again when a node is %s",
      async (_name, change, expected) => {
        store.mockRejectedValue(new Error("redis is gone"));

        await expect(change()).resolves.toBeUndefined();
        await vi.advanceTimersByTimeAsync(retryDelay * 3);

        expect(store).toHaveBeenCalledTimes(4);
        expect(internals.logger.warn).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining("redis is gone"),
        );

        store.mockResolvedValue(true);
        await vi.advanceTimersByTimeAsync(retryDelay * 5);

        expect(store).toHaveBeenCalledTimes(5);
        expect(topologies().at(-1)).toEqual(expected);
        expect(internals.logger.info).toHaveBeenCalledOnce();
      },
    );

    it("should run a single retry for several changes, and save the last topology", async () => {
      store.mockRejectedValue(new Error("redis is gone"));

      await handler.removeNode("id2");
      await handler.removeNode("id3");
      store.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(retryDelay * 5);

      expect(store).toHaveBeenCalledTimes(3);
      expect(topologies().at(-1)).toEqual([]);
      expect(internals.logger.warn).toHaveBeenCalledOnce();
    });

    it("should save a change that failed while an older attempt was pending", async () => {
      store.mockRejectedValueOnce(new Error("redis is gone"));
      await handler.removeNode("id2");

      let answer!: (saved: boolean) => void;
      store.mockReturnValueOnce(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );
      await vi.advanceTimersByTimeAsync(retryDelay);

      store.mockRejectedValueOnce(new Error("redis is gone"));
      await handler.removeNode("id3");
      answer(true);
      await vi.advanceTimersByTimeAsync(retryDelay * 5);

      expect(store).toHaveBeenCalledTimes(4);
      expect(topologies().at(-1)).toEqual([]);
    });

    it("should retry again for an interruption that follows another", async () => {
      store.mockRejectedValueOnce(new Error("redis is gone"));
      await handler.removeNode("id2");
      await vi.advanceTimersByTimeAsync(retryDelay);

      store.mockRejectedValueOnce(new Error("redis is gone"));
      await handler.removeNode("id3");
      await vi.advanceTimersByTimeAsync(retryDelay);

      expect(store).toHaveBeenCalledTimes(4);
      expect(topologies().at(-1)).toEqual([]);
    });

    it("should not wait for a redis that does not answer", async () => {
      store.mockReturnValue(new Promise(() => {}));

      const removal = handler.removeNode("id2");
      await vi.advanceTimersByTimeAsync(refreshDelay);

      await expect(removal).resolves.toBeUndefined();
      expect(internals.logger.warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("timeout"),
      );
    });

    it("should stop trying once the card is disposed", async () => {
      store.mockRejectedValue(new Error("redis is gone"));
      await handler.removeNode("id2");

      await handler.dispose();
      await vi.advanceTimersByTimeAsync(retryDelay * 5);

      expect(store).toHaveBeenCalledOnce();
      expect(internals.retryingSave).toBe(false);
    });

    it("should not start trying when the card is disposed during the save", async () => {
      store.mockImplementation(async () => {
        internals.disposed = true;
        throw new Error("redis is gone");
      });

      await handler.removeNode("id2");
      await vi.advanceTimersByTimeAsync(retryDelay * 5);

      expect(store).toHaveBeenCalledOnce();
      expect(internals.logger.warn).not.toHaveBeenCalled();
    });
  });
});
