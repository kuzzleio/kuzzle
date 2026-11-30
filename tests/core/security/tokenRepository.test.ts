import jwt from "jsonwebtoken";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TokenRepository } from "../../../lib/core/security/tokenRepository";
import * as kerror from "../../../lib/kerror";
import { Token } from "../../../lib/model/security/token";
import type { JSONObject } from "../../../lib/types/JSONObject";
import { sha256 } from "../../../lib/util/crypto";
import { restoreKuzzle, stubAsk, stubKuzzle } from "../../mocks/kuzzle";

describe("#core/security/TokenRepository", () => {
  let kuzzle: JSONObject;

  function stub(security: JSONObject, internal: JSONObject = {}) {
    const bus = stubAsk(() => undefined);

    kuzzle = stubKuzzle({
      ask: bus.ask,
      config: {
        internal,
        repositories: { common: { cacheTTL: 1440000 } },
        security,
      },
      internalIndex: { index: "%kuzzle" },
      onAsk: bus.onAsk,
    });
  }

  beforeEach(() => {
    stub({ authToken: {}, jwt: { gracePeriod: 1234.6 } });
  });

  afterEach(() => {
    restoreKuzzle();
  });

  it("falls back to the deprecated jwt section for its grace period, floored", () => {
    const repository = new TokenRepository();

    expect(Reflect.get(repository, "tokenGracePeriod")).toBe(1234);
  });

  // Up to 2.59, only `jwt.gracePeriod` was read: `authToken.gracePeriod`
  // was silently ignored.
  it("takes its grace period from security.authToken", () => {
    stub({ authToken: { gracePeriod: 5000 }, jwt: {} });

    const repository = new TokenRepository();

    expect(Reflect.get(repository, "tokenGracePeriod")).toBe(5000);
  });

  // The one setting where jwt keeps winning, as it did: see LEGACY_FIRST.
  it("keeps the jwt grace period when both sections set one", () => {
    stub({ authToken: { gracePeriod: 5000 }, jwt: { gracePeriod: 1234 } });

    const repository = new TokenRepository();

    expect(Reflect.get(repository, "tokenGracePeriod")).toBe(1234);
  });

  it("warns about the security.jwt settings the configuration sets", () => {
    stub(
      { authToken: {}, jwt: { gracePeriod: 1234 } },
      { deprecatedSettings: ["security.jwt.gracePeriod"] },
    );

    expect(new TokenRepository()).toBeInstanceOf(TokenRepository);

    expect(kuzzle.log.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        '"security.jwt" is deprecated, use "security.authToken" instead (set: security.jwt.gracePeriod)',
      ),
    );
  });

  it("does not warn when security.jwt is left alone", () => {
    expect(new TokenRepository()).toBeInstanceOf(TokenRepository);

    expect(kuzzle.log.warn).not.toHaveBeenCalled();
  });

  describe("#verifyToken", () => {
    function verifyWithCacheError(error: Error) {
      kuzzle.secret = "secret";
      kuzzle.ask.mockImplementation(async (event: string) => {
        if (event === "core:cache:internal:get") {
          throw error;
        }

        throw new Error(`unexpected ask("${event}")`);
      });

      const token = jwt.sign({ _id: "userId" }, "secret");

      return new TokenRepository().verifyToken(token);
    }

    // The cache server not answering (opt-in ioredis commandTimeout) is a
    // 503 the client can retry: up to 2.61.2-beta.1 it reached the client as
    // a 500 verification_error
    it("answers a cache timeout as services.cache.timeout", async () => {
      await expect(
        verifyWithCacheError(kerror.get("services", "cache", "timeout", 500)),
      ).rejects.toMatchObject({ id: "services.cache.timeout", status: 503 });
    });

    it("still wraps any other cache failure into verification_error", async () => {
      await expect(
        verifyWithCacheError(new Error("boom")),
      ).rejects.toMatchObject({ id: "security.token.verification_error" });
    });
  });

  // Up to 2.63.0, a user's keys were searched without a size: Elasticsearch
  // answered the first 10, so the 11th key and beyond got a 401 (#3269).
  describe("#verifyToken with API keys", () => {
    const USER = "robot";

    /** Signs `count` API keys for USER, in creation order. */
    function signKeys(count: number) {
      return Array.from(
        { length: count },
        (_, i) =>
          Token.APIKEY_PREFIX + jwt.sign({ _id: USER, key: i }, "secret"),
      );
    }

    /**
     * An internal index holding one stored key per token, answering a search
     * the way Elasticsearch does: 10 hits unless a size is given, and no hit
     * on `fingerprint` where the mapping does not index it.
     */
    function storeKeys(tokens: string[], { fingerprintIndexed = true } = {}) {
      const documents = tokens.map((token, i) => ({
        _id: `key-${i}`,
        _source: {
          expiresAt: -1,
          fingerprint: sha256(token),
          ttl: -1,
          userId: USER,
        },
      }));
      const ofUser = documents.filter((d) => d._source.userId === USER);

      kuzzle.internalIndex = {
        get: vi.fn(async (_collection: string, id: string) =>
          documents.find((d) => d._id === id),
        ),
        index: "%kuzzle",
        mExecute: vi.fn(async (_collection, _query, callback) => [
          await callback(ofUser),
        ]),
        search: vi.fn(async (_collection, body, options: JSONObject = {}) => {
          const print = body.query.bool?.filter?.term?.fingerprint;
          const hits =
            print === undefined
              ? ofUser
              : ofUser.filter(
                  (d) => fingerprintIndexed && d._source.fingerprint === print,
                );

          return { hits: hits.slice(0, options.size ?? 10) };
        }),
      };
    }

    function verify(token: string) {
      kuzzle.secret = "secret";

      return new TokenRepository().verifyToken(token);
    }

    it("authenticates every key of a user holding more than 10", async () => {
      const tokens = signKeys(12);
      storeKeys(tokens);

      for (const token of tokens) {
        await expect(verify(token)).resolves.toMatchObject({ userId: USER });
      }
    });

    it("authenticates every key where fingerprint is not indexed", async () => {
      const tokens = signKeys(12);
      storeKeys(tokens, { fingerprintIndexed: false });

      for (const token of tokens) {
        await expect(verify(token)).resolves.toMatchObject({ userId: USER });
      }
      expect(kuzzle.internalIndex.mExecute).toHaveBeenCalled();
    });

    it("lets any other storage failure through", async () => {
      const [token] = signKeys(1);
      storeKeys([token]);
      kuzzle.internalIndex.search.mockRejectedValue(new Error("boom"));

      await expect(verify(token)).rejects.toThrow("boom");
    });

    it("refuses a key the user does not hold", async () => {
      const [stored, unknown] = signKeys(2);
      storeKeys([stored]);

      await expect(verify(unknown)).rejects.toMatchObject({
        id: "security.token.invalid",
      });
    });
  });
});
