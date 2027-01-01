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
# Replace VERSION with the exact published Watt 4 version selected for this project:
npm install wattpm@VERSION

# Install the official skill for your coding agent:
npx skills add platformatic/skills --skill watt

# Read the bundled instructions without an agent:
./node_modules/.bin/wattpm skill
```

Follow our [Quick Start Guide](https://docs.platformatic.dev/docs/getting-started/quick-start)
to get up and running with Watt.

Watt 4 replaces project generators and the import command with agent skills. See
[Use Watt with AI Coding Agents](https://docs.platformatic.dev/docs/guides/use-watt-with-ai-agents).

## Build a standalone executable

From the repository root, use Node.js 26.15.0 and the workspace version of pnpm.
On macOS, the build also uses `codesign` for an ad hoc signature.

```bash
pnpm install --frozen-lockfile
pnpm --filter wattpm run build:sea
```

By default, Node.js mounts Watt and its production dependencies as uncompressed SEA assets
in the virtual file system. To embed a ZIP instead, run `pnpm --filter wattpm run build:sea --zip`.
Both modes produce `packages/wattpm/dist/watt`.

Copy the executable to a machine with the same OS and architecture.
Run `watt start` in your project directory with the application's own dependencies installed.


The discovery skill delegates to the local CLI; references ship with the npm release.
Use the same installation for every read and resolve relative Markdown links against
the current bundled document. The discovery workflow requires Watt 3.74.0+ and `skill`
support. Older installations stop rather than downloading a fallback. Migrating from
v3 requires explicitly selecting destination-version instructions.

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
