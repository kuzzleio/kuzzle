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

import { withTimeout } from "../util/async";
import { NameGenerator } from "../util/name-generator";
import { fork } from "node:child_process";
import { extname } from "node:path";
import type { ChildProcess } from "node:child_process";
import Bluebird from "bluebird";

import "../types";
import type { JSONObject } from "../types/JSONObject";
import type ClusterNode from "./node";

const REDIS_PREFIX = "{cluster/node}/";
const REDIS_ID_CARDS_INDEX = REDIS_PREFIX + "id-cards-index";

export type SerializedIdCard = {
  id: string;
  ip: string;
  birthdate: number;
  topology: string[];
  /**
   * `<package name>@<version>` of the node's external storage driver. Not
   * set with a built-in driver, as on the nodes that predate the drivers.
   */
  storageDriver?: string;
  /**
   * Package of the node's built-in storage driver (e.g.
   * `kuzzle-storage-es-7`), without its version. Not set with an external
   * driver, nor on the nodes that predate 2.61.0: a card with neither field
   * is a built-in node of unknown major version.
   */
  builtInStorageDriver?: string;
};

/**
 * How many heartbeats an ID card outlives the last renewal of its node
 */
const REFRESH_MULTIPLIER = 2;

/**
 * Pause between two attempts to save a topology change that could not be
 * saved, in ms: the pace of the ID card renewals
 */
const SAVE_RETRY_DELAY = 100;

/**
 * How long an ID card outlives the last renewal of its node, in ms
 */
export function idCardTtl(heartbeat: number): number {
  return heartbeat * REFRESH_MULTIPLIER;
}

export class IdCard {
  /**
   * Node unique identifier
   *
   * @example
   *
   * knode-pensive-einstein-844221
   */
  /** Read by `node.ts` (consistency checks, status, logs): the class never
   * reassigns it after construction, and nothing outside writes it. */
  public readonly id: string;

  /**
   * Node IP address
   */
  public readonly ip: string;

  /**
   * Node creation timestamp
   */
  public readonly birthdate: number;

  /**
   * Node known topology composed of node IDs
   *
   * Set<node-id>
   */
  public topology: Set<string>;

  /**
   * The node's external storage driver, `<package name>@<version>`;
   * `undefined` with a built-in one
   */
  public readonly storageDriver?: string;

  /**
   * The package of the node's built-in storage driver; `undefined` with an
   * external one, or on a node older than 2.61.0
   */
  public readonly builtInStorageDriver?: string;

  constructor({
    id,
    ip,
    birthdate,
    topology,
    storageDriver,
    builtInStorageDriver,
  }: SerializedIdCard) {
    this.id = id;
    this.ip = ip;
    this.birthdate = birthdate;
    this.topology = new Set(topology);
    this.storageDriver = storageDriver;
    this.builtInStorageDriver = builtInStorageDriver;
  }

  serialize(): SerializedIdCard {
    const serialized: SerializedIdCard = {
      birthdate: this.birthdate,
      id: this.id,
      ip: this.ip,
      topology: Array.from(this.topology),
    };

    // Left out with a built-in driver: the card stays what it was before the
    // drivers
    if (this.storageDriver !== undefined) {
      serialized.storageDriver = this.storageDriver;
    }

    // A field of its own rather than a value of `storageDriver`: a
    // 2.61.0-beta node reads a card without `storageDriver` as a built-in
    // node, and must keep joining these
    if (this.builtInStorageDriver !== undefined) {
      serialized.builtInStorageDriver = this.builtInStorageDriver;
    }

    return serialized;
  }

  static unserialize(serialized: SerializedIdCard): IdCard {
    return new IdCard(serialized);
  }
}

/**
 * Retrieves the ID cards of the cluster nodes, but the one stored under
 * `ownKey`
 *
 * Each node store it's ID Card under a specific key name. When Redis database
 * is growing, searching for those keys can be quite expensive and can slow down
 * the handshake process.
 *
 * We are storing a set containing ID Card's keys under a set so when a new node
 * is started, it can directly get the other nodes ID Cards with SMEMBERS and
 * then MGET instead of using SCAN.
 *
 * When a new node retrieve the ID Card's keys from the set, it try to get them
 * with MGET, those who cannot be retrieved are expired ID Cards so the node update
 * the set accordingly.
 *
 * A function rather than a method: a starting node reads the cards before it
 * has a card, or a `ClusterNode`, of its own (storage driver check).
 */
export async function getIdCards(ownKey: string | null): Promise<IdCard[]> {
  const idCards: IdCard[] = [];

  let keys: string[] = await global.kuzzle.ask(
    "core:cache:internal:execute",
    "smembers",
    REDIS_ID_CARDS_INDEX,
  );

  keys = keys.filter((nodeIdKey) => nodeIdKey !== ownKey);

  if (keys.length === 0) {
    return idCards;
  }

  const rawIdCards: string[] = await global.kuzzle.ask(
    "core:cache:internal:mget",
    keys,
  );
  const expiredIdCards: string[] = [];

  // `entries()` over the keys: `rawIdCards` is the answer to a mget over
  // exactly these keys, so the pair is what the loop is really walking.
  for (const [i, key] of keys.entries()) {
    // filter keys that might have expired between the key search and their
    // values retrieval
    const raw = rawIdCards[i];

    if (raw !== null && raw !== undefined) {
      idCards.push(IdCard.unserialize(JSON.parse(raw)));
    } else {
      expiredIdCards.push(key);
    }
  }

  // Clean expired ID Card's keys in the index
  await Bluebird.map(expiredIdCards, (idCardKey) => {
    return global.kuzzle.ask(
      "core:cache:internal:execute",
      "srem",
      REDIS_ID_CARDS_INDEX,
      idCardKey,
    );
  });

  return idCards;
}

/**
 * Handles the ID Key stored in Redis, holding node information
 */
export class ClusterIdCardHandler {
  /**
   * Node instance. Represents the local node.
   */
  private readonly node: ClusterNode;

  /**
   * Local node ID Card
   */
  public idCard: IdCard | null = null;

  /**
   * Local node IP address
   */
  private readonly ip: string;

  /**
   * Delay for refreshing the ID Card. The heartbeat timer is run on this delay
   * and the node ID Card should be available on Redis otherwise it will be evicted.
   */
  private readonly refreshDelay: number;

  /**
   * Multiplier used to ensure the node has enough time to refresh it's ID Card
   * before the ID Card refresh delay
   */
  private readonly refreshMultiplier = REFRESH_MULTIPLIER;

  /**
   * Worker thread in charge of refreshing the ID Card once the node has started
   */
  private refreshWorker: ChildProcess | null = null;

  /**
   * Hold the timer in charge of refreshing the ID Card before the worker starts
   */
  private refreshTimer: ReturnType<typeof setInterval> | null = null;

  /**
   * Local node ID
   */
  /** Read by `node.ts` once `createIdCard()` has reserved it. */
  public nodeId: string | null = null;

  /**
   * Local node Redis key
   */
  private nodeIdKey: string | null = null;

  /**
   * Flag to prevent updating the id card if it has been disposed.
   * Prevents race condition if a topology update occurs at the same time as
   * the id card is been disposed because the node is evicting itself from the
   * cluster
   */
  private disposed = false;

  /**
   * Whether `retryTopologySave()` is running
   */
  private retryingSave = false;

  /**
   * Whether a topology change failed to be saved since the last attempt of
   * `retryTopologySave()` was sent
   */
  private unsavedChange = false;

  private readonly logger = global.kuzzle.log.child("cluster:id-card");

  constructor(node: ClusterNode) {
    this.node = node;
    this.ip = node.ip;
    this.refreshDelay = node.heartbeatDelay;
  }

  /**
   * How long an ID card outlives the last renewal of its node, in ms
   */
  get ttl(): number {
    return idCardTtl(this.refreshDelay);
  }

  /**
   * Generates and reserves a unique ID for this node instance.
   * Makes sure that the ID is not already taken by another node instance.
   *
   * The first candidate is `global.nodeId` — the id the rest of the process
   * logs under. It used to draw its own from the same generator with the same
   * `knode` prefix, so every node carried two indistinguishable identities and
   * no cluster log line could be matched to a process (TD-59, #2764).
   *
   * The loop stays: `global.nodeId` is itself a random draw, but a stale IdCard
   * left in Redis by a crashed incarnation can still hold the key, and Kuzzle
   * can run without a `Backend`, in which case there is no `global.nodeId` at
   * all. Either way the next turn draws a fresh name, exactly as before.
   */
  async createIdCard(): Promise<void> {
    let reserved;
    // `undefined` after the first turn, which is what makes the `??` below
    // fall through to a fresh draw — so the declaration has to admit it.
    let candidate: string | undefined = global.nodeId;

    do {
      this.nodeId =
        candidate ?? NameGenerator.generateRandomName({ prefix: "knode" });
      candidate = undefined;
      this.nodeIdKey = `${REDIS_PREFIX}${this.nodeId}`;
      this.idCard = new IdCard({
        birthdate: Date.now(),
        builtInStorageDriver: this.node.builtInStorageDriver,
        id: this.nodeId,
        ip: this.ip,
        storageDriver: this.node.storageDriver,
        topology: [],
      });

      // Sequential by design: retry with a new name until one is free
      reserved = await this.save({ creation: true }); // NOSONAR (S9382)
    } while (!reserved);

    await this.addIdCardToIndex();

    // Same extension as this module, not a hard-coded `.js`: the functional
    // cluster starts Kuzzle from source with `-r ts-node/register`, where this
    // file is `lib/cluster/idCardHandler.ts` and its neighbour is a `.ts` too;
    // a built Kuzzle runs the same code from `dist/` with both as `.js`.
    // `fork()` inherits `process.execArgv`, so a child spawned from a `.ts`
    // parent gets the same loader and can require a `.ts`.
    // Held in a local as well as on `this`: the field is nullable (it has no
    // worker before this line) and the compiler drops that narrowing across the
    // callbacks registered below.
    const refreshWorker = this.constructWorker(
      `${__dirname}/workers/IDCardRenewer${extname(__filename)}`,
    );

    this.refreshWorker = refreshWorker;

    refreshWorker.on("message", async (message: JSONObject) => {
      // A renewal racing the disposal finds the card deleted: not a failure
      if (message.error && !this.disposed) {
        await this.node.evictSelf(message.error);
      }
    });

    refreshWorker.on("close", async () => {
      if (!this.disposed) {
        this.disposed = true;
        await this.node.evictSelf("ID Card renewer worker closed unexpectedly");
      }
    });

    // Transfer informations to the worker
    refreshWorker.send({
      action: "start", // start the worker
      kuzzle: {
        config: global.kuzzle.config,
        id: global.kuzzle.id,
      },
      nodeIdKey: this.nodeIdKey,
      // Used to configure a redis the same way as the Cache Engine does
      redis: {
        config: global.kuzzle.config.services.internalCache,
        name: "internal_adapter",
      },
      refreshDelay: this.refreshDelay,
      refreshMultiplier: this.refreshMultiplier,
    });

    this.startTemporaryRefresh(refreshWorker);
  }

  /**
   * Helper method to mock worker instantiation in unit tests
   */
  private constructWorker(path: string): ChildProcess {
    const childProcess = fork(path);

    const exitHandler = () => {
      if (!childProcess.killed || childProcess.connected) {
        try {
          childProcess.disconnect();
        } catch {
          // It could happens that the worker has been killed before the dispose causing disconnect to fail
        }
      }
    };

    process.on("exit", exitHandler);
    process.on("SIGINT", exitHandler);
    process.on("SIGTERM", exitHandler);
    return childProcess;
  }

  /**
   * Start refreshing the ID Card before the worker starts to ensure the ID Card
   * is refreshed.
   *
   * Once the worker starts, this timer will be stopped.
   */
  private startTemporaryRefresh(refreshWorker: ChildProcess) {
    this.refreshTimer = setInterval(async () => {
      try {
        await this.save();
      } catch (error) {
        this.logger.error(
          `An error occurred while refreshing the ID card during WorkerThread startup: ${error}`,
        );
      }
    }, this.refreshDelay * this.refreshMultiplier);

    // Handed the worker rather than reading `this.refreshWorker`, for the
    // reason already stated where that field is assigned: it is nullable, and
    // this method runs on the line after it is filled.
    refreshWorker.on(
      "message",
      ({ initialized }: { initialized: JSONObject }) => {
        if (initialized) {
          clearInterval(this.refreshTimer ?? undefined);
          this.refreshTimer = null;
        }
      },
    );
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }

    this.disposed = true;

    if (
      this.refreshWorker &&
      this.refreshWorker.connected &&
      !this.refreshWorker.killed &&
      this.refreshWorker.channel
    ) {
      try {
        this.refreshWorker.send({ action: "dispose" });
      } catch {
        // It could happens that the worker has been killed before the dispose causing send to fail
      }
    }

    clearInterval(this.refreshTimer ?? undefined);
    this.refreshTimer = null;

    // The worker deletes the card too, but nothing waits for it: the process
    // usually exits first, and the card then outlives it by a TTL, long
    // enough for a node restarted on this IP to take it for a live duplicate
    //
    // Bounded like each renewal (#3181): this runs on the shutdown that a
    // failed renewal starts, and the redis that made it fail is likely mute
    if (this.nodeIdKey !== null) {
      const nodeIdKey = this.nodeIdKey;

      try {
        await withTimeout(
          (async () => {
            await global.kuzzle.ask("core:cache:internal:del", nodeIdKey);
            await global.kuzzle.ask(
              "core:cache:internal:execute",
              "srem",
              REDIS_ID_CARDS_INDEX,
              nodeIdKey,
            );
          })(),
          this.refreshDelay,
        );
      } catch (error) {
        this.logger.warn(
          `Could not delete the ID card ${this.nodeIdKey}: it expires in ${this.ttl}ms (${
            error instanceof Error ? error.message : String(error)
          })`,
        );
      }
    }
  }

  /**
   * Retrieves the ID cards from other nodes: see `getIdCards()`
   */
  getRemoteIdCards(): Promise<IdCard[]> {
    return getIdCards(this.nodeIdKey);
  }

  /**
   * Adds a remote node IdCard to the node known topology. Does not reject when
   * the card cannot be saved: see `saveTopology()`
   */
  async addNode(id: string): Promise<void> {
    if (this.disposed || this.idCard === null || this.idCard.topology.has(id)) {
      return;
    }

    this.idCard.topology.add(id);

    await this.saveTopology();
  }

  /**
   * Removes a remote node IdCard from the node known topology. Does not reject
   * when the card cannot be saved: see `saveTopology()`
   */
  async removeNode(id: string): Promise<void> {
    if (!this.disposed && this.idCard?.topology.delete(id)) {
      await this.saveTopology();
    }
  }

  /**
   * Saves a topology change, in the background if redis cannot take it now.
   *
   * Never rejects: the change is already applied on this node, and whether the
   * node may stay in the cluster is for the renewal of its ID card to decide.
   * Rejecting made every node leave a cluster whose redis was interrupted, as
   * soon as a first one left (#3288).
   */
  private async saveTopology(): Promise<void> {
    try {
      await this.writeTopology();
    } catch (error) {
      this.unsavedChange = true;

      if (this.disposed || this.retryingSave) {
        return;
      }

      this.logger.warn(
        `Could not save the cluster topology in the ID card, trying again until redis answers: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );

      // Not awaited, and never rejects
      void this.retryTopologySave();
    }
  }

  /**
   * Tries again until the topology is saved, or this node leaves: the renewal
   * of the ID card gives up on a redis that stays unreachable. Each attempt
   * writes the topology of the moment, later changes included.
   */
  private async retryTopologySave(): Promise<void> {
    this.retryingSave = true;

    try {
      while (!this.disposed) {
        // Sequential by design: an attempt follows the failure of the previous
        await Bluebird.delay(SAVE_RETRY_DELAY); // NOSONAR (S9382)

        if (this.disposed) {
          return;
        }

        this.unsavedChange = false;

        try {
          await this.writeTopology(); // NOSONAR (S9382)

          // Another change failed while this attempt, sent before it, was
          // pending
          if (this.unsavedChange) {
            continue;
          }

          this.logger.info("Cluster topology saved: redis answers again");
          return;
        } catch {
          // Already logged, once, by `saveTopology()`
        }
      }
    } finally {
      this.retryingSave = false;
    }
  }

  /**
   * Only writes over an existing card: a late write must not bring back a card
   * that has expired, or that `dispose()` has deleted. The next renewal finds
   * the card missing and evicts the node.
   *
   * Bounded like each renewal (#3181), for a redis that stops answering.
   */
  private async writeTopology(): Promise<void> {
    await withTimeout(this.save({ onlyIfExists: true }), this.refreshDelay);
  }

  /**
   * Store the key under which this node ID Card is stored inside the set.
   *
   * This set is an index to retrieve ID Cards faster.
   */
  async addIdCardToIndex(): Promise<void> {
    await global.kuzzle.ask(
      "core:cache:internal:execute",
      "sadd",
      REDIS_ID_CARDS_INDEX,
      this.nodeIdKey,
    );
  }

  /**
   * Saves the local node IdCard into Redis
   *
   * @returns True if the key was set
   */
  private async save({
    creation = false,
    onlyIfExists = false,
  }: { creation?: boolean; onlyIfExists?: boolean } = {}): Promise<boolean> {
    if (!this.idCard) {
      return false;
    }

    return global.kuzzle.ask(
      "core:cache:internal:store",
      this.nodeIdKey,
      JSON.stringify(this.idCard.serialize()),
      { onlyIfExists, onlyIfNew: creation, ttl: this.ttl },
    );
  }
}
