import SharedConfiguration from './_shared-configuration.md'

# Configuration

Platformatic Runtime is configured with a configuration file. The file is a module that exports
its configuration, so it reads [environment variables](#environment-variables) directly.

## Configuration Files

The Platformatic CLI automatically detects and loads the configuration file in the current working directory. There are four names, listed [here](../../file-formats.md#configuration-files), and one file per directory.

Alternatively, you can use the `--config` option to specify a configuration file path for most `wattpm` CLI commands. The examples in this reference are written as `watt.config.ts`; the same configuration in JavaScript differs only in that it carries no type annotations.

## Functional configuration

`createWattConfig`, and every capability factory (`createNodeConfig`, `createViteConfig`, and so
on), also accept a function instead of a plain object. The function can be sync or async; it is
called once, and its resolved return value becomes the configuration:

```ts config
import { createWattConfig } from 'wattpm'

export default createWattConfig(({ command, mode, production, env }) => ({
  watch: command === 'dev',
  logger: { level: mode === 'staging' ? 'debug' : production ? 'warn' : 'info' },
  applications: [/* … */]
}))
```

The function receives a `ConfigContext` (exported as a type by every capability, and by
`@platformatic/basic`):

- **`command`** (`'dev' | 'build' | 'start' | 'exec'`) - The CLI verb that triggered evaluation.
  `'exec'` covers every non-boot evaluation, including capability commands such as
  `db:migrations:apply`.
- **`mode`** (`string`) - A free-form variant name. Defaults to `'development'` under `wattpm dev`
  and `'production'` under `wattpm build`/`wattpm start`; override it with `--mode <name>`. Mode
  selects which env files are loaded (see [environment variables](#environment-variables)); it is
  not injected as an environment variable.
- **`production`** (`boolean`) - `true` under `start`, `--production`, and `build` (build always
  produces production artifacts).
- **`env`** (`object`) - A snapshot of `process.env` taken after env-file merging, at the start of
  evaluation. It does not include values from an `env` block. The context, including `env`, is
  frozen.
- **`root`** (`string`) - The absolute directory of the configuration file.
- **`addWatchFile(path)`** (`function`) - Declares a file the configuration reads (rather than
  imports), so `wattpm dev` watches it too. It is a no-op outside a watching command.

A bare function export (`export default (ctx) => createNodeConfig({ ... })`) works the same way as
passing the function to the factory.

Per-application configuration files accept the same functional form and receive the same context.

## `caches`

The top-level `caches` setting in `watt.config.js` or `watt.config.ts` applies to every application
in the runtime. One dedicated worker hosts all named caches.

| Setting | Caches available at startup |
| --- | --- |
| Omitted or `false` | Caching is disabled. Watt starts no cache worker. |
| `true`, `{}` or `{ default: true }` | One in-memory cache named `default`. |
| `{ products: true }` | Two in-memory caches: `default` and `products`. |
| `{ default: false }` | An empty registry. Applications can create caches at runtime. |
| `{ default: false, products: { ttl: 60000 } }` | Only `products`, with a one-minute lifetime. |

Each key is a non-empty cache name. Its value is an options object, `true` (equivalent to `{}`),
or `false` (omit this name at startup). The [cache API](./globals.md#application-caches) accepts
the same options objects when creating caches.

### Cache options

| Option | Meaning |
| --- | --- |
| `adapter` | `memory` (default), `valkey` or `redis` (alias for `valkey`). |
| `ttl` | Fresh lifetime in milliseconds. `0` disables expiration. |
| `staleTtl` | Additional time in milliseconds to retain a stale entry after its fresh lifetime. |
| `maxEntries` | Maximum number of entries in local memory. This does not limit the size of the Valkey database. |
| `expirationResolution` | Interval in milliseconds between local expiration cleanup runs. |

All numeric options above accept non-negative integers.

### Valkey and Redis options

Both adapter names require `@platformatic/memoria-valkey` in the Watt project. If it is missing,
Watt reports `PLT_RUNTIME_MISSING_VALKEY_ADAPTER` at startup or when creating a cache dynamically.

| Option | Meaning |
| --- | --- |
| `prefix` | Storage namespace. Defaults to the cache name. |
| `url` | Standalone connection URL. `valkey://` and `redis://` use plain TCP; `valkeys://` and `rediss://` enable TLS. Supports credentials and a numeric database path. Excludes `connection` and `nodes`. |
| `connection` | Standalone connection options or options shared by cluster nodes, such as credentials and TLS settings. |
| `nodes` | Non-empty array of cluster seed addresses, port numbers or objects with `host` and/or `port`. |
| `cluster` | Cluster client options. Requires `nodes`. |
| `tracking` | Invalidation mode: `auto`, `native` or `pubsub`. |

See [Share a product cache between Watt applications](../../guides/cache-application-data.md)
for an example that starts in memory and moves to Valkey or Redis.

## Package version mismatches

Watt checks the loaded `wattpm`, `@platformatic/runtime`, and `@platformatic/foundation`
versions before validating applications. Capabilities released together with Watt are checked against the same
`wattpm` version, including automatically detected applications. When using the runtime
programmatically without the CLI, its version is the reference instead.

By default, major differences fail, minor differences warn, patch differences are allowed, and
prerelease differences fail. Set `versionMismatch` in the main configuration to override the
minor, patch, and prerelease policy:

```ts config
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  versionMismatch: 'warn', // Use 'error' to reject every version difference.
  applications: [{ id: 'api', path: './web/api' }]
})
```

Major differences always fail. Build metadata is ignored. This policy also applies to differences
between the configuration factory and the capability loaded by the worker. Third-party capability
versions are not compared against Watt's version. This also excludes independently released adapters
in the `@platformatic` scope, such as PHP and pg-hooks; their factory/implementation checks still apply.

Diagnostics include the actual installed versions and paths, which can differ when launching
through `npx`. Align the installed packages to resolve `PLT_RUNTIME_PACKAGE_VERSION_MISMATCH`
errors for the core chain or `PLT_PACKAGE_VERSION_MISMATCH` for capabilities;
factory/implementation mismatches retain the `PLT_CAPABILITY_VERSION_SKEW` error code.

<SharedConfiguration/>
