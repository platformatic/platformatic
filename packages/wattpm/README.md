![The Platformatic logo](https://github.com/platformatic/platformatic/raw/HEAD/assets/banner-light.png)

# Watt, the Application Server for Node.js

[![npm](https://img.shields.io/npm/v/wattpm)](https://www.npmjs.com/package/wattpm)
[![CI](https://github.com/platformatic/platformatic/actions/workflows/ci.yml/badge.svg)](https://github.com/platformatic/platformatic/actions/workflows/ci.yml)
[![NPM version](https://img.shields.io/npm/v/platformatic.svg?style=flat)](https://www.npmjs.com/package/platformatic)

Watt, Platformatic's Node.js application server, allows you to run multiple Node.js applications that are centrally managed.

By using Watt, you gain access to a virtual mesh network, fast logging via [Pino](https://getpino.io/),
monitoring through [Prometheus](https://prometheus.io/), and [OpenTelemetry](https://opentelemetry.io/) integrations.

Watt supports the stacks you love most, including [Next.js](https://nextjs.org/), [Astro](https://astro.build/),
[Express](https://expressjs.com/), and [Fastify](https://fastify.dev/).

## Install

```bash
# Create a new application
npx wattpm@latest create

# Or install manually:
npm install wattpm
```

Follow our [Quick Start Guide](https://docs.platformatic.dev/docs/getting-started/quick-start)
to get up and running with Watt.

## Build an application executable

Use Node.js 26.15.0 or newer to build a single executable containing Watt, your application,
its production dependencies, and its assets:

```bash
wattpm sea --output dist/my-app
```

Uncompressed assets are the default and recommended format. `--zip` is opt-in;
avoid it until using a Node.js release containing
[nodejs/node#68332](https://github.com/nodejs/node/pull/68332), which fixes repeated
archive scans for ZIP VFS directory and missing-path lookups that can slow startup.
The fix is merged but not yet released as of December 21, 2026.

Dependencies must already be installed with a `node_modules` layout. The command builds all
applications first; use `--no-build` to package existing build output. It does not install or
update dependencies, and asks for confirmation before building if the output already exists.
TypeScript declarations (`.d.ts`, `.d.mts`, `.d.cts`) and their maps are omitted
from both the application and its dependencies. Use `--include` if runtime code
explicitly needs them; installed files are left untouched for compilation.

Copy the executable to a compatible machine with the same OS and architecture. No Node.js,
package manager, project source, or `node_modules` directory is required there:

```bash
./dist/my-app --env /etc/my-app/production.env
```

Native addons (`.node`) and their supporting libraries are extracted to a private temporary
directory only when requested by the loader. Other packages remain in the VFS. The target
needs a suitable writable temporary filesystem and compatible native binaries.
Production commands that spawn subprocesses are not supported. The embedded filesystem is
read-only: keep uploads, caches, databases, and secrets outside the executable.

See the [SEA command reference](../../docs/reference/wattpm/cli-commands.md#wattpm-sea) for
file selection, configuration, and compatibility details.

## Build a standalone Watt executable

From the repository root, use Node.js 26.15.0 and the workspace version of pnpm.
On macOS, the build also uses `codesign` for an ad hoc signature.

```bash
pnpm install --frozen-lockfile
pnpm --filter wattpm run build:sea
```

By default, Node.js mounts Watt and its production dependencies as uncompressed SEA assets
in the virtual file system. To embed a ZIP instead, run `pnpm --filter wattpm run build:sea --zip`.
The ZIP startup warning above also applies to standalone Watt executables.
Both modes produce `packages/wattpm/dist/watt`.

Copy the executable to a machine with the same OS and architecture.
Run `watt start` in your project directory with the application's own dependencies installed.

## Agent instructions

Starting with Watt 3.74.0, the local CLI exposes release-matched instructions offline:

```bash
wattpm skill
wattpm skill references/frameworks/nextjs.md
```

Use the project's installed binary for every read. Relative Markdown links resolve
against the current document inside the bundle. See the
[AI agent guide](https://docs.platformatic.dev/docs/guides/use-watt-with-ai-agents).
Watt 3's existing scaffolding and import commands remain supported.

## Documentation

- [Quick Start](https://docs.platformatic.dev/docs/getting-started/quick-start)
- [Running Your Project in Watt](https://docs.platformatic.dev/docs/getting-started/port-your-app)
- [Reference](https://docs.platformatic.dev/docs/reference/wattpm/overview)
- [Guides](https://docs.platformatic.dev/docs/guides/build-modular-monolith)

Check out our full documentation at [platformatic.dev](https://platformatic.dev).

## Support

If you run into a bug, issues or have a suggestion for improvement, please raise an
[issue on GitHub](https://github.com/platformatic/platformatic/issues/new).

## License

[Apache 2.0](../../LICENSE)
