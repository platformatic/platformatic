import Issues from '../../getting-started/issues.md';

# Watt CLI Commands

Watt provides two main CLI tools for different purposes:

- **`wattpm`** - Primary command for creating, managing, and running Watt applications
- **`platformatic`** - Legacy command with additional utilities and backwards compatibility

## Installation

Install Watt globally for the best development experience:

```bash
npm install -g wattpm
```

Or install as a project dependency:

```bash
npm install wattpm
# then run with npx
npx wattpm --help
```

## Global Options

These options are available for all `wattpm` commands:

- `-r, --no-pretty` - Disable pretty-printed output for logs and console messages
- `-v, --verbose` - Enable verbose output for detailed information
- `-S, --socket <path>` - Path for the control socket. If not specified, the default platform-specific location is used.
- `-V, --version` - Display the current wattpm version
- `-h, --help` - Show help information

## Core Watt Commands (`wattpm`)

These are the primary commands for working with Watt applications:

### `wattpm skill [FILE]`

Available from **Watt 3.74.0**. Prints the bundled Watt 3 agent skill or one of its
Markdown references to stdout, without a logo or log prefix. The contents match the
installed release and are available offline, even outside a Watt project.

```bash
wattpm skill
wattpm skill references/frameworks.md
wattpm skill references/frameworks/nextjs.md
wattpm help skill
```

`FILE` defaults to `SKILL.md` and is relative to the bundled skill directory. Resolve
links relative to the document containing them, then pass the normalized bundle-relative
path to the same local CLI. Absolute paths, non-Markdown files, directories, and symlinks
escaping the bundle are rejected with `PLT_INVALID_SKILL_FILE`. Missing documents report
`PLT_SKILL_FILE_NOT_FOUND`; both errors produce a nonzero exit status.

Use the project's local installation when following the
[AI agent workflow](../../guides/use-watt-with-ai-agents.md). Existing v3 scaffolding
and import commands remain supported.

### `wattpm create` or `wattpm init`

Creates a new Watt application with interactive setup using `wattpm-utils`.

```bash
wattpm create my-app
wattpm init  # creates in current directory
```

**Options:**

- `-l, --latest` - Use the latest version of watt-utils
- `-c, --config <name>` - Configuration file name (default: `watt.json`)
- `-s, --skip-dependencies` - Don't install dependencies after creating files
- `-P, --package-manager <manager>` - Use specific package manager (`npm`, `yarn`, `pnpm`)
- `-M, --module <name>` - Additional application generator modules (can be used multiple times)

**Example:**

```bash
wattpm create my-api
wattpm init --skip-dependencies --package-manager pnpm
```

### `wattpm dev`

Starts your Watt application in development mode with hot reloading.

You can also trigger manual reloading by typing `rs` followed by a carriage return.

```bash
wattpm dev [directory]
```

**Options:**

- `-c, --config <path>` - Path to configuration file (auto-detected by default)

**Example:**

```bash
wattpm dev
wattpm dev ./my-app --config custom-watt.json
```

### `wattpm start`

Starts your Watt application in production mode.

```bash
wattpm start [directory]
```

**Options:**

- `-c, --config <path>` - Path to configuration file (auto-detected by default)
- `-i, --inspect` - Start Node.js inspector for debugging

**Example:**

```bash
wattpm start
wattpm start ./dist --inspect
```

### `wattpm build`

Builds all applications in your Watt application for production.

```bash
wattpm build [directory]
```

**Options:**

- `-c, --config <path>` - Path to configuration file (auto-detected by default)

**Example:**

```bash
wattpm build
wattpm build ./src --config watt.production.json
```

### `wattpm sea`

Builds a single executable containing a Watt project, Watt itself, installed production
dependencies, and application assets. Unlike the standalone Watt CLI executable, the
generated executable starts the embedded application directly.

```bash
wattpm sea [directory] --output dist/my-app
```

Uncompressed assets are the default and recommended format. ZIP compression is opt-in
with `--zip`, but avoid it until building with a Node.js release containing
[nodejs/node#68332](https://github.com/nodejs/node/pull/68332). Without that fix,
ZIP-backed VFS directory and missing-path lookups repeatedly scan the archive,
which can substantially slow application startup. The fix is merged into Node.js
`main` but is not included in the published releases as of December 21, 2026.

**Requirements:**

- Build with Node.js **26.15.0 or newer**. This does not change the Node.js requirement
  for other Watt commands.
- Install dependencies before building, using a `node_modules` layout. npm, pnpm
  workspace links, and nested dependency versions are supported; Yarn Plug'n'Play
  without `node_modules` is not.
- On macOS, `codesign` must be available for the generated ad hoc signature.
- Build on the target operating system and architecture. Native system libraries
  required by the Node.js executable must also be available on the target.

**Options:**

- `-c, --config <path>`: Select the runtime or standalone application configuration.
  For example, `wattpm sea --config watt-sea.json` embeds that selection even if a
  different `watt.json` exists. Rebuild to change the selected file.
- `-e, --env <path>`: Environment file used during the build. Its contents are not
  copied into the executable as an environment file. Relative paths are resolved
  from the configuration directory, as with `wattpm build`.
- `-o, --output <path>`: Output executable, relative to the invocation directory.
  Defaults to `dist/<project-directory-name>` within the project, with `.exe` on Windows.
  If the output exists, an interactive confirmation is requested before building any
  application (default: no). Without a terminal, an existing output fails immediately.
  Before running application builds, Watt backs up an approved existing executable
  in the system temporary directory. If a build cleans `dist`, Watt restores the
  original before packaging. The new executable replaces it only after packaging succeeds.
  On Windows, an explicit output must end in `.exe`.
- `--zip`: Opt in to ZIP compression. Disabled by default; uncompressed individual
  assets are recommended until the Node.js ZIP VFS startup fix described above is released.
- `--no-build`: Package existing production build output instead of rebuilding.
- `--include <pattern>`: Include normally omitted files. Repeatable; application
  paths are relative to the project root, including `node_modules/` dependency paths.
  Dependencies of the embedded Watt launcher use the `watt/node_modules/` prefix.
- `--exclude <pattern>`: Omit additional source files. Repeatable; patterns are
  relative to the project root.

**File selection and dependencies:**

The command packages project files, including build output, static files, configuration
files, templates, and migrations. It omits `node_modules`, test and fixture directories,
coverage, documentation, and hidden files, except `.next`, `.output`, `.well-known`,
and `.platformatic-build.json`. TypeScript declarations (`.d.ts`, `.d.mts`, `.d.cts`)
and their `.map` files are omitted from both application files and dependencies.
The installed files remain available during the build. If code reads declarations
at runtime, explicitly select them with `--include`, for example
`--include 'node_modules/my-package/**/*.d.ts'`.
Executable TypeScript sources and ordinary JavaScript source maps are not excluded
by this rule. Use `--include` for additional application resources:

```bash
wattpm sea --output dist/my-app --include 'docs/schemas/**' --exclude '**/*.map'
```

Production dependencies, optional dependencies present on the build machine, and
required peers are collected separately from the installed graph. Development-only
dependencies are omitted unless needed as an application's capability. No packages
are downloaded and dependency versions are not re-resolved.

Files named `.env`, `.env.*`, `*.env`, `.npmrc`, `.session-key`, and files ending in
`.pem`, `.key`, `.p12`, or `.pfx` are always omitted, even with `--include`.
Watt also excludes runtime and application `envfile` paths resolved at build time,
regardless of filename. These
rules are not a general secret detector: review other files in the project and exclude
any sensitive content before packaging. Framework builds can inline environment
variables into their output; do not provide secrets as frontend build variables.

Configuration files are embedded without substituting their environment placeholders.
Environment-based topology and application paths must remain compatible with the
files selected at build time. Configured application paths must be relative and stay
inside the project. Source-file and source-directory symlinks are rejected rather than
changing module resolution. Installed dependency links may point to workspace packages
outside the project and are materialized separately.
Repeated links to the same installed package retain a single module instance within
each thread through dependency-path canonicalization.

**Running the executable:**

```bash
./dist/my-app
./dist/my-app --env /etc/my-app/production.env
./dist/my-app --inspect
./dist/my-app --help
```

The executable starts in production mode. Runtime environment variables and an external
`.env` file configure it as usual. An explicit `--env` path is resolved from the real
invocation directory and overrides the runtime's `envfile` setting. Relative
runtime and application `envfile` paths also resolve from the invocation directory.
For example, deploy `services/api/settings` there if the API application specifies
`"envfile": "services/api/settings"`. The executable does not need the
original project, Node.js, a package manager, or installed dependencies.

**Deployment checklist:**

1. Build on each target OS and CPU architecture with dependencies installed for
   the bundled Node.js ABI. On Linux, match the target libc (glibc or musl).
2. Check imports from omitted directories. For example, if the gateway loads a
   JSON schema from `docs/schemas` and `oss` contains a release template with an
   invalid `package.json`, use `--include docs/schemas --exclude oss`.
3. Generate types before packaging. In Platformatic DB applications, set
   `types.autogenerate` to `false` in the packaged configuration. Creating a
   `types` directory in the read-only filesystem fails with `EROFS`. Database
   migrations can still run against a writable external database.
4. Avoid relying on directory listing order. `fs.readdir()` can return entries in
   a different order in the embedded filesystem than on disk, even when Watt adds
   files in sorted order. For example, suppose a Fastify plugin named `env`
   provides `app.env`. If another plugin reads `app.env` during registration,
   add `dependencies: ['env']` to that plugin's `fastify-plugin` metadata so
   `@fastify/autoload` registers `env` first.
5. Test from an empty directory with only the executable and its external environment
   file. Exercise routes that load native modules as well as startup. If the default
   temporary filesystem is mounted `noexec`, set `TMPDIR` (or `TEMP` on Windows)
   to a private, writable location that permits loading shared libraries.

**Limitations:**

- Native addons are embedded and materialized lazily. On the first resolution of a
  `.node` file, or a direct `process.dlopen()` call for an embedded file, Watt copies
  its package and supporting shared-library packages into a private temporary directory.
  Other JavaScript packages remain in the VFS; an unused native addon is not extracted.
  Worker threads share the extraction directory and coordinate concurrent requests.
- The temporary filesystem must have enough space and permit loading native code.
  Use the standard `TMPDIR`/`TEMP` environment variables to select a suitable location
  before launching the executable. Extraction failures report
  `PLT_RUNTIME_SEA_NATIVE_EXTRACTION`. Cleanup is attempted on normal process exit;
  abrupt termination or mapped DLLs on Windows can leave private temporary files behind.
- Addons must match the target OS, architecture, and Node.js ABI. This mechanism
  does not translate arbitrary VFS paths passed to C/C++ code for unrelated file access.
- Explicit subprocess-based production commands fail with `PLT_SEA_UNSUPPORTED_APPLICATION`.
  Application code or capabilities that invoke external executables are not made portable
  by packaging them. A SEA is not a general-purpose `node` interpreter.
- The embedded filesystem is read-only. Configure real writable locations for uploads,
  caches, SQLite databases, and other mutable data.
- Worker threads, logging transports, and telemetry use Watt's SEA preload support.
  Applications that create their own workers must also arrange for their embedded
  modules to be available in those workers.
- VFS SEA builds do not enable startup snapshots or V8 code caching.

**Build errors:**

| Code | Meaning |
| --- | --- |
| `PLT_SEA_NODE_VERSION` | The build process needs Node.js 26.15.0 or newer. |
| `PLT_RUNTIME_SEA_NATIVE_EXTRACTION` | A requested native addon could not be materialized on disk at runtime. |
| `PLT_SEA_DEPENDENCY_NOT_FOUND` | A required dependency is missing from the installed graph. |
| `PLT_SEA_UNSUPPORTED_PATH` | An application path escapes the source root, or a selected source file is a symlink. |
| `PLT_SEA_UNSUPPORTED_APPLICATION` | An application uses an absolute deployment path or a subprocess production command. |
| `PLT_SEA_BUILD_FAILED` | Dependency materialization, Node.js SEA generation, or signing failed. |

### `wattpm install`

Installs dependencies for the application and all its applications.

```bash
wattpm install [directory]
```

**Options:**

- `-c, --config <path>` - Path to configuration file
- `-p, --production` - Install only production dependencies
- `-P, --package-manager <manager>` - Use specific package manager

**Example:**

```bash
wattpm install --production
wattpm install --package-manager yarn
```

### `wattpm update`

Updates all Platformatic packages to their latest compatible versions.

```bash
wattpm update [directory]
```

**Options:**

- `-c, --config <path>` - Path to configuration file
- `-f, --force` - Force updates even if they violate package.json version ranges

**Example:**

```bash
wattpm update
wattpm update --force
```

## Application Commands

Some capabilities expose commands for a specific application. These commands are discovered from your project configuration and shown under **Applications Commands** in:

```bash
wattpm help
```

Examples include database migration commands such as `service-db:migrations:apply` and capability-specific commands such as Next standalone packing.

### `wattpm <app-id>:pack`

Creates a self-contained standalone bundle for a Next.js application.

```bash
wattpm <app-id>:pack
```

**Requirements:**

- the target application must use `@platformatic/next`
- Next.js must be configured with `output: "standalone"`
- the Platformatic application config must set `next.standalone: true`

**Options:**

- `-o, --output <path>` - Output directory for the packed bundle
- `--no-build` - Fail if the standalone build output is missing instead of building it first

**Example:**

```bash
wattpm my-next-app:pack --output .platformatic/next-bundle
```

The resulting bundle is intended to be started with:

```bash
./node_modules/.bin/wattpm start
```

## Application Management Commands

These commands help you manage running Watt applications:

### `wattpm ps`

Lists all currently running Watt applications.

```bash
wattpm ps
```

### `wattpm stop`

Stops a running Watt application.

```bash
wattpm stop [id]
```

**Arguments:**

- `id` - Process ID or application name (optional if only one app is running)

### `wattpm restart`

Restarts all applications in a running application (picks up application changes, not main config).

```bash
wattpm restart [id] [application...]
```

**Arguments:**

- `id` - Process ID or application name (optional if only one app is running)
- `application` - Name of the application to restart (if omitted, all applications are restarted).

### `wattpm reload`

Reloads a running application completely (picks up all changes including main config).

```bash
wattpm reload [id]
```

**Arguments:**

- `id` - Process ID or application name (optional if only one app is running)

## Application Management Commands

### `wattpm applications`

Lists all applications in a running application.

```bash
wattpm applications [id]
```

**Arguments:**

- `id` - Process ID or application name (optional if only one app is running)

### `wattpm applications:add`

Adds new applications to a running application from a configuration file.

```bash
wattpm applications:add [id] path1 [path2] [...]
```

**Arguments:**

- `id` - Process ID or application name (optional if only one app is running)
- `paths` - A folder containing an application or a JSON file containing the applications to add

**Options:**

- `-s, --save` - Save the added applications to the application configuration file

**Note:** If the `paths` argument is a path to a JSON file, it should be an array. The contents follow the same format of the [application](../runtime/configuration#applications) property.

### `wattpm applications:remove`

Removes applications from a running application.

```bash
wattpm applications:remove [id] application1 [application2] [...]
```

**Arguments:**

- `id` - Process ID or application name (optional if only one app is running)
- `applications` - List of application IDs to remove

**Options:**

- `-s, --save` - Remove the applications from the application configuration file

**Example:**

```bash
wattpm applications:remove my-app api-app database-app --save
```

### `wattpm import`

Imports an external application into your Watt application.

```bash
wattpm import [directory] [url]
```

**Arguments:**

- `directory` - Application directory (default: current directory)
- `url` - URL or GitHub repository to import. Supports multiple formats:
  - GitHub shorthand: `user/repo`
  - Git URL: `https://github.com/user/repo.git`
  - Git URL with branch fragment: `https://github.com/user/repo.git#branch-name`

**Options:**

- `-c, --config <path>` - Configuration file path
- `-i, --id <name>` - Service ID (default: repository basename)
- `-p, --path <path>` - Local path for the application (default: application ID)
- `-H, --http` - Use HTTP instead of SSH for GitHub URLs
- `-b, --branch <name>` - Branch to clone (overrides URL fragment, default: `main`)
- `-s, --skip-dependencies` - Don't install application dependencies
- `-P, --package-manager <manager>` - Package manager to use

**Branch Specification:**

You can specify a branch in two ways during import:

1. **URL Fragment**: Append `#branch-name` to the git URL
2. **Flag**: Use the `-b/--branch` flag (takes precedence over URL fragment)

**Note:** When manually editing the configuration file to add applications with URLs, you must use the URL fragment syntax (`url#branch`) to specify a branch, as the `-b` flag is only available during the `import` command.

**Examples:**

```bash
# Import using GitHub shorthand
wattpm import platformatic/hello-world

# Import with explicit ID
wattpm import https://github.com/user/my-application.git --id my-application

# Import specific branch using URL fragment
wattpm import https://github.com/user/repo.git#develop

# Import specific branch using flag
wattpm import --http --branch develop user/repo

# Flag overrides URL fragment (will clone 'main' branch)
wattpm import https://github.com/user/repo.git#develop -b main
```

### `wattpm-utils resolve`

Downloads and resolves all external applications defined in your configuration.

```bash
wattpm-utils resolve [directory]
```

**Options:**

- `-c, --config <path>` - Configuration file path
- `-u, --username <name>` - Username for private repositories
- `-p, --password <token>` - Password/token for private repositories
- `-s, --skip-dependencies` - Don't install application dependencies
- `-P, --package-manager <manager>` - Package manager to use

**Branch Specification in Configuration:**

When manually editing your configuration file to add applications with git URLs, specify branches using the URL fragment syntax (`url#branch`):

```json
{
  "applications": [
    {
      "id": "my-app",
      "url": "https://github.com/user/repo.git#develop"
    }
  ]
}
```

Example:

```bash
wattpm-utils resolve --username myuser --password $GITHUB_TOKEN
```

**Packages Specification in Configuration:**

You can specify npm packages, including version, by using the `npm:` protocol in the URL:

```json
{
  "applications": [
    {
      "id": "my-app",
      "url": "npm:myapp"
    }
  ]
}
```

The example above will install the latest version. But you can provide a version (including semver ranges):

```json
{
  "applications": [
    {
      "id": "my-app",
      "url": "npm:myapp@0.2.0"
    }
  ]
}
```

## Scheduler Commands

Scheduler commands inspect and control jobs in a running Watt runtime. The optional `runtime` argument is the runtime
process ID or name. It can be omitted when only one runtime is available.

### `wattpm scheduler`

Lists the scheduler jobs registered by the runtime and its applications.

```bash
wattpm scheduler [runtime]
```

The output includes the job name, cron expression, source, paused state, and next scheduled run.

### `wattpm scheduler:pause`

Pauses a scheduler job. This stops future local triggers but does not cancel an execution already in progress.

```bash
wattpm scheduler:pause [runtime] <name>
```

### `wattpm scheduler:resume`

Resumes a paused scheduler job so that its local cron trigger can run again.

```bash
wattpm scheduler:resume [runtime] <name>
```

### `wattpm scheduler:run`

Runs a scheduler job immediately. The job can be run while paused, which allows an external coordinator to trigger a
job without returning local ownership to the runtime.

```bash
wattpm scheduler:run [runtime] <name>
```

The `name` argument is the unique scheduler job name from the runtime `scheduler` configuration or an application
scheduled-task group.

## Debugging and Inspection Commands

### `wattpm logs`

Streams logs from a running application or specific application.

```bash
wattpm logs [id] [application]
```

**Arguments:**

- `id` - Process ID or application name (optional if only one app is running)
- `application` - Specific application name (optional, streams from all applications if omitted)

**Example:**

```bash
wattpm logs
wattpm logs my-app api-application
```

### `wattpm inject`

Injects HTTP requests into a running application for testing.

```bash
wattpm inject [id] [application]
```

**Arguments:**

- `id` - Process ID or application name (optional if only one app is running)
- `application` - Application name (optional, uses the entrypoint if omitted and one exists)

**Options:**

- `-m, --method <verb>` - HTTP method (default: `GET`)
- `-p, --path <path>` - Request path (default: `/`)
- `-H, --header <header>` - Request headers (can be used multiple times)
- `-d, --data <body>` - Request body data
- `-D, --data-file <file>` - Read request body from file
- `-o, --output <file>` - Write response to file
- `-f, --full-output` - Include response headers in output

**Examples:**

```bash
wattpm inject --path /api/health
wattpm inject --method POST --header "Content-Type: application/json" --data '{"name": "test"}'
wattpm inject my-app api-application --path /users --output response.json
```

### `wattpm repl`

Starts an interactive Node.js REPL (Read-Eval-Print Loop) session inside a running application's worker thread. This allows you to inspect and interact with your application at runtime for debugging and exploration.

```bash
wattpm repl [id] <application>
```

**Arguments:**

- `id` - Process ID or runtime name (optional if only one runtime is running)
- `application` - Application name (if omitted, auto-connects when single application or lists available applications)

**Available Context:**

The REPL session provides access to:

- `app` - The Fastify application instance (for service-based applications)
- `capability` - The application capability object with configuration and methods
- `platformatic` - The global platformatic object with messaging, events, and configuration
- `config` - The application's configuration object
- `logger` - The application logger

**REPL Commands:**

Standard Node.js REPL commands are available:

- `.exit` - Exit the REPL session
- `.help` - Show available REPL commands
- `.break` - Clear the current multi-line expression
- `.clear` - Reset the REPL context
- `.save <file>` - Save REPL history to a file
- `.load <file>` - Load a file into the REPL session

**Examples:**

```bash
# Auto-connect if single application, or list available applications
wattpm repl

# Start REPL in a specific application
wattpm repl api-service

# Start REPL with explicit runtime name and application
wattpm repl my-app api-service

# Start REPL using runtime PID
wattpm repl 12345 api-service
```

**Example REPL Session:**

```javascript
api-service> app.server.address()
{ address: '::', family: 'IPv6', port: 3000 }

api-service> Object.keys(platformatic)
[ 'logger', 'events', 'messaging', 'config', ... ]

api-service> config.id
'api-service'

api-service> await app.inject({ method: 'GET', url: '/health' })
{ statusCode: 200, ... }

api-service> .exit
```

### `wattpm env`

Displays environment variables for a running application or application.

```bash
wattpm env [id] [application]
```

**Arguments:**

- `id` - Process ID or application name (optional if only one app is running)
- `application` - Application name (optional, shows app-level env if omitted)

**Options:**

- `-t, --table` - Display variables in table format

**Example:**

```bash
wattpm env --table
wattpm env my-app database-application
```

### `wattpm config`

Displays configuration for a running application or application.

```bash
wattpm config [id] [application]
```

**Arguments:**

- `id` - Process ID or application name (optional if only one app is running)
- `application` - Application name (optional, shows app config if omitted)

**Example:**

```bash
wattpm config
wattpm config my-app api-application
```

## Performance Profiling Commands

### `wattpm pprof start`

Starts CPU profiling for applications in a running application.

```bash
wattpm pprof start [id] [application]
```

**Arguments:**

- `id` - Process ID or application name (optional if only one app is running)
- `application` - Application name (optional, profiles all applications if omitted)

**Options:**

- `--all-workers, -a` - Profile every worker of each application. By default only one worker per application is profiled to keep the overhead low.

**Example:**

```bash
wattpm pprof start                      # Start profiling all applications (auto-detect runtime)
wattpm pprof start api-application          # Start profiling specific application (auto-detect runtime)
wattpm pprof start my-app               # Start profiling all applications in specific app
wattpm pprof start my-app api-application   # Start profiling specific application in specific app
wattpm pprof start 12345 api-application    # Start profiling specific application using PID
wattpm pprof start --all-workers api-application # Start profiling all workers of an application
```

### `wattpm pprof stop`

Stops CPU profiling and saves profile data as `pprof-{application}-{timestamp}.pb` files.

```bash
wattpm pprof stop [id] [application]
```

**Arguments:**

- `id` - Process ID or application name (optional if only one app is running)
- `application` - Application name (optional, stops profiling all applications if omitted)

**Options:**

- `--all-workers, -a` - Stop profiling on every worker of each application and save one profile file per worker, named `pprof-{type}-{application}-{workerIndex}-{timestamp}.pb`.
- `--dir, -d` - Directory to save the profile data to (default: current working directory).

**Example:**

```bash
wattpm pprof stop                      # Stop profiling all applications (auto-detect runtime)
wattpm pprof stop api-application          # Stop profiling specific application (auto-detect runtime)
wattpm pprof stop my-app               # Stop profiling all applications in specific app
wattpm pprof stop my-app api-application   # Stop profiling specific application in specific app
wattpm pprof stop 12345 api-application    # Stop profiling specific application using PID
wattpm pprof stop --all-workers api-application  # Save one profile per worker
```

### `wattpm heap-snapshot`

Takes a V8 heap snapshot of a running application and saves it as a `.heapsnapshot` file. The resulting file can be loaded in Chrome DevTools (Memory tab) for analysis.

Heap snapshot data is streamed directly to disk without buffering the entire snapshot in memory.

```bash
wattpm heap-snapshot [id] [application]
```

**Arguments:**

- `id` - Process ID or application name (optional if only one app is running)
- `application` - Application name (optional, snapshots all applications if omitted)

**Options:**

- `-d, --dir <path>` - Directory to save the heap snapshot to (default: current working directory)

**Example:**

```bash
wattpm heap-snapshot                                  # Snapshot all applications (auto-detect runtime)
wattpm heap-snapshot api-application                  # Snapshot specific application (auto-detect runtime)
wattpm heap-snapshot my-app                           # Snapshot all applications in specific app
wattpm heap-snapshot my-app api-application           # Snapshot specific application in specific app
wattpm heap-snapshot 12345 api-application            # Snapshot specific application using PID
wattpm heap-snapshot --dir /tmp/snapshots my-app      # Save to specific directory
```

Output files are saved with the naming pattern `heap-{application}-{timestamp}.heapsnapshot`.

## Advanced Commands

### `wattpm patch-config`

Applies configuration patches using JavaScript files.

```bash
wattpm patch-config [directory] <patch-file>
```

**Arguments:**

- `directory` - Application directory (default: current directory)
- `patch-file` - JavaScript file that exports a patch function

**Options:**

- `-c, --config <path>` - Configuration file path

**Patch file format:**

```javascript
// patch.js
export default function (runtime, applications) {
  return {
    runtime: [
      /* JSON Patch operations for runtime config */
    ],
    applications: [
      /* JSON Patch operations for application configs */
    ]
  }
}
```

**Example:**

```bash
wattpm patch-config ./patches/production.js
```

### `wattpm admin`

Starts the Watt administration web interface.

```bash
wattpm admin [latest]
```

**Options:**

- `-l, --latest` - Use the latest version of watt-admin
- `-P, --package-manager <manager>` - Package manager for installing watt-admin

**Example:**

```bash
wattpm admin latest
```

## Utility Commands

### `wattpm help`

Displays help information.

```bash
wattpm help [command]
```

**Arguments:**

- `command` - Show help for a specific command

**Example:**

```bash
wattpm help
wattpm help create
```

### `wattpm version`

Displays the current Watt version.

```bash
wattpm version
```

## Configuration Files

Watt automatically detects configuration files in this order:

1. `watt.json` / `watt.json5`
2. `platformatic.json` / `platformatic.json5`
3. `platformatic.yml` / `platformatic.yaml`
4. `platformatic.tml` / `platformatic.toml`

For more details, see [Configuration File Formats](../../file-formats.md).

## Common Workflows

### Creating a New Application

```bash
# Create a new Watt app
wattpm create my-app
cd my-app

# Start in development mode
wattpm dev

# In another terminal, test it
wattpm inject --path /api/health
```

### Adding an External Service

```bash
# Import an application from GitHub
wattpm import platformatic/example-application

# Resolve all external applications
wattpm-utils resolve

# Restart to pick up changes
wattpm restart
```

### Production Deployment

```bash
# Build the application
wattpm build

# Start in production mode
wattpm start

# Monitor logs
wattpm logs
```

<Issues />
