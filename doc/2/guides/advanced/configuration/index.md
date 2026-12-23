---
code: false
type: page
order: 100
title: Configuration | Kuzzle Advanced | Guide | Core
meta:
  - name: description
    content: Configure Kuzzle
  - name: keywords
    content: Kuzzle, Documentation, kuzzle write pluggins, General purpose backend, opensource,  Configuration
---

# Configuring Kuzzle

The Kuzzle **configuration** is stored in a [kuzzlerc file](https://github.com/kuzzleio/kuzzle/blob/master/.kuzzlerc.sample.jsonc) found in the root folder of your Kuzzle installation.

Kuzzle uses [rc](https://github.com/dominictarr/rc) to **override** its default configuration by either:

- loading parameters from a `.kuzzlerc` file ([sample file](https://github.com/kuzzleio/kuzzle/blob/master/.kuzzlerc.sample.jsonc)) ;
- loading parameters from environment variables with a `kuzzle_` prefix.

## Use .kuzzlerc file

You can write your custom config parameters in a `.kuzzlerc` and store it in `$HOME/.kuzzlerc` or [one of these locations](https://github.com/dominictarr/rc/blob/master/README.md#standards):

```json
{
  "services": {
    "storageEngine": {
      "client": {
        "node": "http://localhost:9200"
      }
    }
  }
}
```

## Use Environment Variables

The name of the environment variable must match the path of the configuration parameter in the `.kuzzlerc` file. To set the name of the environment variable:

- Use the prefix `kuzzle_`,
- then append the parameter path (as defined in the `.kuzzlerc` file) by using a **double underscore** `__` to separate each level of its hierarchy.

For example, the `.kuzzlerc` parameter `services.storageEngine.client.node` in example 1, is represented by the environment variable `kuzzle_services__storageEngine__client__node`:

```bash
export kuzzle_services__storageEngine__client__node="http://localhost:9200"
```

You can also pass stringified JSON values this way to override non-scalar values such as objects or arrays.
To do so, prefix a valid stringified JSON with `*json:` to instruct Kuzzle to parse the content of the value as JSON.

Examples:

```bash
export kuzzle_security__restrictedProfileIds='*json:["default","foo","bar"]'
export kuzzle_services__common='*json:{"defaultInitTimeout":120000, "retryInterval":1000}'
```

### Docker Compose

Environment variables are particularly handy when running Kuzzle in a **Docker** container. Using **Docker Compose**, they can easily be configured in the `environment` section of the `docker-compose.yml` file. For example, here's how we pass environment variables to Kuzzle in our default docker-compose file:

```yaml
services:
  kuzzle:
    image: kuzzleio/kuzzle:2
    cap_add:
      - SYS_PTRACE
    depends_on:
      - redis
      - elasticsearch
    environment:
      - kuzzle_services__storageEngine__client__node=http://elasticsearch:9200
      - kuzzle_services__internalCache__node__host=redis
      - kuzzle_services__memoryStorage__node__host=redis
      - kuzzle_security__authToken__secret=<a long random secret>
      - NODE_ENV=production

  redis:
    image: redis:8

  elasticsearch:
    image: kuzzleio/elasticsearch:7
    ulimits:
      nofile: 65536
```

:::info
For an exhaustive list of configuration parameters, please refer to the [kuzzlerc sample file](https://github.com/kuzzleio/kuzzle/blob/master/.kuzzlerc.sample.jsonc).
:::

## Commonly used sections

### Application logs

The `server.appLogs` section sets the log level (`level`, default `info`) and where the logs are sent (`transport`: stdout, a file, Loki or Elasticsearch). See the [Internal Logger](/core/2/guides/advanced/internal-logger#configure-the-logger) guide.

```bash
export kuzzle_server__appLogs__level=debug
```

### Authentication tokens

The `security.authToken` section configures the authentication tokens:

| Key | Default | Description |
|---|---|---|
| `secret` | `null` | Secret used to sign the tokens. **Set it in production**: without it, Kuzzle generates one and stores it in Elasticsearch |
| `algorithm` | `HS256` | Signing algorithm |
| `expiresIn` | `1h` | Default token time to live |
| `maxTTL` | `-1` | Maximum time to live a user can ask for at login, in milliseconds (`-1`: no limit) |
| `gracePeriod` | `1000` | Duration in milliseconds during which a refreshed token is still accepted |

```bash
export kuzzle_security__authToken__secret="<a long random secret>"
```

::: warning
`security.jwt` is the deprecated name of this section: use `security.authToken`. A key set under `security.jwt` still applies when `security.authToken` does not set it, and Kuzzle logs a deprecation warning at startup. <SinceBadge version="2.60.0"/>

Before Kuzzle 2.60, `security.authToken.gracePeriod` was ignored, and `security.jwt.algorithm`, `expiresIn` and `maxTTL` were ignored too. To keep existing configurations working, a `gracePeriod` set under both names is still read from `security.jwt`.
:::

### Securing Redis

Kuzzle uses Redis for its internal cache (`services.internalCache`) and for the [memory storage](/core/2/api/controllers/memory-storage) (`services.memoryStorage`). By default it connects without credentials, which is only acceptable on a private network that nothing else can reach. Everything in this section applies to [Valkey](/core/2/guides/compatibility#cache-redis-and-valkey) as well.

The `options` object of both sections is handed as-is to the [ioredis](https://github.com/redis/ioredis) client, so authentication and encryption need no Kuzzle-specific setting:

| ioredis option | Use |
|---|---|
| `password` | Password set by the Redis `requirepass` directive |
| `username` + `password` | A Redis 6+ ACL user |
| `tls` | TLS connection (`ca`, `cert`, `key`, `servername`...) |
| `sentinelUsername`, `sentinelPassword` | Credentials of the Sentinel instances, when using Sentinel |

They work the same way with a single server, Sentinel or a Redis cluster. Set them on **both** sections, even when they point at the same server:

```bash
export kuzzle_services__internalCache__options__password="<redis password>"
export kuzzle_services__memoryStorage__options__password="<redis password>"
```

A password set through an environment variable is kept as text, even when it looks like a number (`0123` stays `0123`).

::: warning
Kuzzle hands the `services.internalCache` configuration to a worker process as JSON. A `Buffer` set from code reaches it as a plain `{ type, data }` object, and functions (such as an ioredis `retryStrategy`) are dropped. Give TLS keys and certificates as PEM text, and do not rely on functions in options the internal cache needs.
:::

#### When Redis stops answering

If Redis stops answering while the connection stays open (a network policy or a partition dropping packets, a failover that does not reset connections), ioredis waits for an answer until the operating system closes the connection, which can take several minutes. In a cluster, the node notices before its registration expires (`cluster.heartbeat` × 2 after its last renewal) and shuts down. But the API requests already waiting on Redis keep waiting, and the node only exits after 30 seconds.

To make these requests fail instead, set the ioredis `commandTimeout` option (in milliseconds) on both sections:

```bash
export kuzzle_services__internalCache__options__commandTimeout=5000
export kuzzle_services__memoryStorage__options__commandTimeout=5000
```

A command Redis has not answered within this delay fails, and so does the request that sent it, with a [`services.cache.timeout`](/core/2/api/errors/error-codes/services) error (503). Before you set it:

- It applies to every command, in normal operation too. Choose a value well above your slowest legitimate command (large `SCAN`, `MGET` or memory storage operations), and above `cluster.heartbeat` (2 seconds by default).
- A write that timed out may still have been applied by Redis.

Kuzzle does not set it by default.

#### Secrets in API answers and dumps

[server:getConfig](/core/2/api/controllers/server/get-config) and [admin:dump](/core/2/api/controllers/admin/dump) never return a secret: the value of any key named like one (`password`, `passphrase`, `secret`, `token`, `apiKey`, `credentials`, `privateKey`, `key`, `pfx`, `auth`...) is replaced with `"***"`, the key itself is kept so that one can still tell whether it is set, and credentials in URLs (`https://user:password@host`) become `https://user:***@host`. This applies to plugin and application configuration too. The `security` section and `http.routes` are not returned at all. The dump masks the environment variables (`nodejs.json`) with the same rule.

::: warning
A dump also holds a core dump of the Kuzzle process (`core.gz`), which contains its whole memory, secrets included: no redaction can apply to it. Never attach a full dump to a support ticket as-is; send the JSON files only, unless asked for the core dump through a secure channel.
:::

## Use Backend.config property

<SinceBadge version="2.8.0" />

::: info
You can change the configuration only during the `setup` phase, before starting the application.
:::

The configuration of Kuzzle is also accessible through the [Backend.config](/core/2/framework/classes/backend-config) property.

It is possible to **read or edit values of the configuration**.

The set of keys that can be configured is available in the file [.kuzzlerc.sample.jsonc](https://github.com/kuzzleio/kuzzle/blob/master/.kuzzlerc.sample.jsonc)

::: info
See the [Configuration](/core/2/guides/advanced/configuration) guide for more information on how to configure Kuzzle.
:::

**Example:** _Change configuration values_

```js
// Read a configuration value
console.log(`Kuzzle will listen on port ${app.config.content.server.port}`);

// Allow more concurrent requests
app.config.content.limits.concurrentRequests = 200;

// Listen to port 4242
app.config.content.server.port = 4242;
```
