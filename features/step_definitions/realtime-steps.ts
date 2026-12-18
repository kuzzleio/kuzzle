import { Then } from "@cucumber/cucumber";
import type KuzzleWorld from "../support/world";

// TODO should is deprecated it needs to be removed
// eslint-disable-next-line @typescript-eslint/no-require-imports
const should = require("should");

async function subscribe(
  world: KuzzleWorld,
  index: string,
  collection: string,
  filters: Record<string, unknown>,
) {
  if (!world.props.subscriptions) {
    world.props.subscriptions = {};
  }

  const roomId = await world.sdk.realtime.subscribe(
    index,
    collection,
    filters,
    (notification: any) => {
      world.props.subscriptions[`${index}:${collection}`].notifications.push(
        notification,
      );
    },
  );

  world.props.subscriptions[`${index}:${collection}`] = {
    notifications: [],
    unsubscribe: () => world.sdk.realtime.unsubscribe(roomId),
  };
}

Then(
  "I subscribe to {string}:{string} notifications",
  async function (this: KuzzleWorld, index, collection) {
    await subscribe(this, index, collection, {});
  },
);

Then(
  "I subscribe to {string}:{string} notifications with the filters:",
  async function (this: KuzzleWorld, index, collection, filters) {
    await subscribe(this, index, collection, JSON.parse(filters));
  },
);

Then(
  "I unsubscribe from the current room via the plugin",
  async function (this: KuzzleWorld) {
    const roomId = this.props.result.roomId;
    const connectionId = this.props.result.connectionId;

    const response = await this.sdk.query({
      action: "unregisterSubscription",
      body: {
        connectionId,
        roomId,
      },
      controller: "functional-test-plugin/accessors",
    });

    this.props.result = response.result;
  },
);

Then(
  "I should have receive {string} notifications for {string}:{string}",
  function (this: KuzzleWorld, rawNumber, index, collection) {
    return this.retry(() => {
      const expectedCount = parseInt(rawNumber, 10);

      should(
        this.props.subscriptions[`${index}:${collection}`].notifications,
      ).have.length(expectedCount);
    });
  },
);

Then(
  "I should receive realtime notifications for {string}:{string} matching:",
  function (this: KuzzleWorld, index, collection, datatable, done) {
    const tryAssert = () => {
      const expectedNotifications = this.parseObjectArray(datatable);

      should(
        this.props.subscriptions[`${index}:${collection}`],
      ).not.be.undefined();

      const subscription = this.props.subscriptions[`${index}:${collection}`];

      should(subscription.notifications).be.length(
        expectedNotifications.length,
      );

      for (let i = 0; i < expectedNotifications.length; i++) {
        should(subscription.notifications[i]).matchObject(
          expectedNotifications[i],
        );
      }
    };

    setTimeout(() => {
      try {
        tryAssert();

        done();
      } catch {
        // retry later
        setTimeout(() => {
          tryAssert();

          done();
        }, 500);
      }
    }, 100);
  },
);
