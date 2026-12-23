# Watt 3 CLI

Use the project's local installation consistently. These examples assume that
`wattpm` resolves to that installation; use its explicit binary path when necessary.
Do not fall back to a global binary or an implicit `npx` download.

## Bundled instructions

Available from 3.74.0:

```sh
wattpm skill
wattpm skill references/frameworks/nextjs.md
wattpm help skill
```

The command prints release-matched Markdown verbatim and works offline without a
project configuration. Paths are relative to the bundle root. Resolve Markdown links
relative to the document containing them, not the shell working directory.

Invalid paths, non-Markdown targets, and escaping symlinks fail with
`PLT_INVALID_SKILL_FILE`. Missing documents fail with `PLT_SKILL_FILE_NOT_FOUND`.
The CLI exits unsuccessfully for these errors or extra positional arguments.

## Help and lifecycle

```sh
wattpm help
wattpm help start
wattpm --version
wattpm dev
wattpm build
wattpm start
```

Check help for the installed release's config, environment, and inspector options.
Build before production startup. Preserve original framework scripts when introducing
Watt scripts so a custom build does not recursively invoke `wattpm build`.

```sh
wattpm ps
wattpm applications my-app
wattpm stop my-app
wattpm restart my-app
wattpm reload my-app
```

Use runtime and application IDs returned by discovery. Restart/reload have different
scope; inspect help and the configuration change before choosing either operation.

## Application executables

Use Node.js 26.15.0 or newer for `wattpm sea`; other commands retain Watt 3's normal
Node.js requirement.

```sh
wattpm sea --output dist/my-app
wattpm sea --output dist/my-app --no-build
./dist/my-app --env /etc/my-app/production.env
```

The command packages an application, not just the Watt CLI. It uses installed production
dependencies without installing or updating them. If the output exists, confirmation
is requested before building (default: no); without a terminal, the command fails early.
Run the executable on a compatible machine with the same OS and architecture.

Uncompressed assets are the default and recommended format. `--zip` is opt-in.
Avoid ZIP until using a Node.js release containing
[nodejs/node#68332](https://github.com/nodejs/node/pull/68332): repeated archive scans
for directory and missing-path lookups can substantially slow startup. The fix is
merged into `main` but not released as of December 21, 2026.

Native addons are materialized on demand with their package resources and supporting
shared libraries. They require a writable temporary filesystem that permits native code
loading, plus matching OS, architecture, and Node.js ABI. Other packages stay in the VFS.
Explicit subprocess production commands are unsupported. Keep mutable data outside
the read-only bundle. Generate types before packaging and disable
`types.autogenerate` in Platformatic DB services. Include runtime assets from
omitted directories with `--include docs/schemas`, for example. Use `--config`
to select a nonstandard configuration filename. Verify startup and native routes
in a clean directory with an external `--env` file and a writable `TMPDIR` or
`TEMP` that permits loading shared libraries.

TypeScript declarations (`.d.ts`, `.d.mts`, `.d.cts`) and their source maps are omitted
from application and dependency assets after the build. For packages that read these
files at runtime, use an explicit inclusion such as
`--include 'node_modules/my-package/**/*.d.ts'`. Ordinary TypeScript runtime sources
and JavaScript source maps remain eligible.

Environment files and common credential files are omitted, but review other project
files and framework build output for secrets. Configuration placeholders remain
runtime-configurable. Use `--include` and `--exclude` for application resources outside
the default file selection, and inspect `wattpm help sea` for the installed options.

## Existing scaffolding and dependency workflows

Watt 3 retains `create`, `init`, and `add`. These are distinct from runtime
`applications:add` / `applications:remove`, which manage applications in a running instance.

```sh
wattpm help create
wattpm create
wattpm init
wattpm add
```

Use generators only when requested and preserve existing files. Avoid `--latest` when
the goal is to stay on major 3. See [scaffolding](scaffolding.md) for direct file creation.

Import, resolve, install, update, and patch-config workflows remain available through
the v3 runtime/application command integration. They can change files, checkouts, and
dependencies. Inspect their help in the target project before execution; do not use
forced updates to bypass version constraints during routine v3 maintenance.

## Diagnostics

```sh
wattpm logs my-app api
wattpm inject my-app api --path /health
wattpm inject my-app api --method POST --path /users \
  --header 'Content-Type: application/json' --data '{"name":"Alice"}'
wattpm metrics my-app
wattpm pprof start my-app api
wattpm pprof stop my-app api
wattpm heap-snapshot my-app api
```

Only use routes known to exist. `env` and `config` expose runtime information that may
contain secrets; inspect it locally and redact values in reports. `repl` evaluates code
in the running application, so it needs the same care as executing project code.

## Scheduling and administration

```sh
wattpm scheduler my-app
wattpm scheduler:pause my-app job-name
wattpm scheduler:resume my-app job-name
wattpm scheduler:run my-app job-name
wattpm admin
```

Confirm scheduler argument syntax with help and remember that manually running a job
can modify external state. The admin command can invoke an external tool; it is not
needed to read bundled skills.

See [operations](operations.md), [scheduler](scheduler.md), and [performance](performance.md).
