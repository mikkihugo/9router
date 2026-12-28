# Muse provider: local Muse Code CLI transport (`@muse-code/sdk`)

## Overview

The existing `muse` provider (`open-sse/providers/registry/muse.js`) supports an opt-in,
per-connection transport that drives the locally installed, signed-in `muse` CLI through
Meta's official [`@muse-code/sdk`](https://github.com/meta-models/muse-code-sdk) (MIT,
pinned `1.5.1` in lockstep with Muse Code CLI `1.5.1`) over MSP (`muse serve` on stdio).

There is **no separate provider id**: model ids stay `muse/<model>`, combos and account
fallbacks are unchanged, and the subscription credential never leaves the Muse Code CLI.
No impersonation, captured client payloads, or tool renaming is used.

| Connection | Stored credential | Transport |
| --- | --- | --- |
| API key (`authType: "apikey"`, key set) | Model API key | HTTP `https://api.meta.ai/v1/*` (unchanged) |
| Meta OAuth (`authType: "oauth"`) | Minted `LLM\|…` subscription key | HTTP `https://api.meta.ai/v1/*` (default unchanged) |
| Local Muse Code CLI (`providerSpecificData.authMode: "muse-cli"`) | **None** | `@muse-code/sdk` → `muse serve` (MSP stdio) |

### Selection and default recommendation

- `resolveTransport("muse", sourceFormat, credentials)` returns `MUSE_CLI_TRANSPORT`
  (`format: "openai"`, `baseUrl: "muse-cli://sdk"`) only when `isMuseCliConnection(credentials)`
  is true. `PROVIDERS.muse` is untouched, so the HTTP transport baseline is byte-identical.
- `getExecutor("muse")` returns `MuseExecutor extends DefaultExecutor`: HTTP connections run
  `DefaultExecutor.execute` unchanged; `muse-cli` connections lazily `import("./muse-cli.js")`.
- `chatCore.js` passes `credentials` to both `resolveTransport` calls, so every client wire
  format (Chat Completions, Responses, Claude) translates to OpenAI Chat for the SDK executor,
  which returns `responseFormat: "openai"` for the existing response translators.
- Creating a connection: dashboard → Muse → **API Key or Muse CLI** → **Connection Type →
  Local Muse Code CLI**. `POST /api/providers` and `/api/providers/validate` accept the keyless
  mode; Validate/Test and model listing run `model/list` (a query, never a turn — zero tokens).
  Saving an API key onto a `muse-cli` connection via `PUT /api/providers/[id]` clears
  `authMode` and switches it back to HTTP. Any caller of the protected dashboard API can
  select `muse-cli` (same trust boundary as creating any other provider connection; dashboard
  authentication/authorization is unchanged).
- **Recommendation (default unchanged):** keep existing Meta OAuth connections on HTTP by
  default and make `muse-cli` an explicit per-connection opt-in. Auto-switching existing OAuth
  accounts on upgrade would silently spawn local subprocesses and drop Responses-only features
  (`encrypted_content` reasoning replay, hosted tools). For **new** subscription connections on
  a machine with a signed-in `muse` CLI, prefer `muse-cli`: subscription-minted `LLM|…` keys sent
  directly to `api.meta.ai` are rejected with 403 by Meta's client-attestation checks on non-Muse
  clients (`can1357/oh-my-pi#17435`, `#17444`), whereas the official SDK path is supported.

## SDK findings (1.5.1)

- **Host & turns:** `MuseClient.spawn({ args: ["serve", ...], clientInfo })` (`clientInfo.name`
  must match `[a-z0-9_]+`, e.g. `ninerouter`). `client.startSession({ workspaceRoot, modelId,
  approvalMode })`, `session.setModel({ modelId })`, and `session.sendUserTurn({ input: [{ type:
  "text", text }], reasoningEffort })`. Stream `turn.deltas()` where `field` is `undefined` or
  `"text"` (`agentMessage` answer text); `summary.N` is reasoning and `output` is tool output.
  `await turn.completed` settles on every exit (`params.terminal`, `params.error`, `params.usage`).
- **Async tool answers (`tools/list`, `tools/call`):** MSP's server→client request set is only
  `"approval/request" | "userInput/request"` (`msp.d.ts:4470`) — MSP has **no** `tools/list` or
  `tools/call` request. Prior art (`@jonathand34/opencode-plugin-muse`) bridges host tools by
  running a **loopback Streamable-HTTP MCP server** on `127.0.0.1:<ephemeral>` protected by a
  random bearer token, granted with `capabilities.requestedCapabilities: ["sessionMcp"]` and
  attached per session via `config.mcpServers`. Because that MCP server is independent of any
  single turn, `tools/call` **can be answered asynchronously across separate 9router HTTP
  requests**: turn N emits OpenAI `tool_calls` and finishes; the client executes the tool and
  returns `role: "tool"` on HTTP request N+1, which settles the pending loopback MCP response.
  Two blockers before enabling tools in phase 2 (both observed in prior art):
  1. Muse's approval policy only lets bridged MCP calls survive under `allowAll` (`denyUnmatched`
     refuses them with `deny_unmatched`; saved rules are command-prefix scoped and cannot name
     an MCP tool).
  2. `--disable-write` / `--disable-shell` are reported to the model, which then declines the
     bridged host's write/shell tools; prior art instead fences Muse's own tools via a private
     `run.toolset` allowlist (`mcp__<server>__*`). Phase 1 has no tools, so the restrictive flags
     below are safe and do not affect text answers.
- **`esbuild`:** `@muse-code/sdk` declares `dependencies: { "esbuild": "0.28.2" }`, but only the
  terminal-plugin build CLI (`@muse-code/sdk/plugin` → `muse-code-plugin build`) uses it. The MSP
  runtime (`dist/src/**`) imports no external package (`grep -rn esbuild dist/src` → no hits), so
  `esbuild` is **not** a runtime requirement for this provider (though package managers still
  install it as a transitive dependency).

## Process, session, and security lifecycle

- **Host:** one `muse serve` process per 9router Node process (`open-sse/services/museCliHost.js`),
  spawned lazily and shared by both turns and `model/list` probes (Validate/Test and model
  listing reuse the running host rather than spawning a second ~515 MB CLI process).
- **Workspace & child `TMPDIR`:** placed as disjoint siblings under
  `<DATA_DIR|~/.9router>/muse-cli/` (via `open-sse/utils/writableDataDir.js`):
  `workspace-*` (empty, non-repo, removed on host exit) and `tmp/` (`0700`, kept for
  reuse). `MuseClient.spawn` overrides the child's `TMPDIR`/`TEMP`/`TMP` to that
  sibling `tmp/` directory (`chmod 0700` is also applied to a pre-existing `tmp/`).
  Muse Code 1.5.1 refuses to start when `TMPDIR`'s process-lifetime tool-output
  root (`<TMPDIR>/tbh-process-lifetime-memory-*`) lands **"inside the configured
  workspace or repository"** — e.g. `workspace=/tmp/ws-*` with `TMPDIR=/tmp` exits
  1. The workspace is deliberately an empty **non-repository** directory.
  (`doubt=1`: whether the host also discovers an ancestor `.git` root when
  defining "repository" — e.g. if `<DATA_DIR>` sits inside a git checkout — is
  inferred from the binary's error string, not documented in the public SDK;
  falsifier: a workspace inside a git repository triggers or alters the refusal.)
  `assertMuseCliDirPlacement` compares **realpaths** (`fs.realpathSync` through
  the deepest existing ancestor) before `mkdtemp` creates the workspace, so a
  symlinked `tmp/` pointing into `workspace-*` is rejected without leaving a
  stray directory, a symlinked `tmp/` is rejected via `lstat` before any `chmod`,
  and `os.tmpdir()` itself is forbidden. At startup, `sweepStaleMuseWorkspaces`
  uses explicit ownership sidecars (`<workspace>.owner.json` holding `{pid,
  startTicks, hostname}`, written atomically via a same-directory temp file +
  rename with mode `0600`, keeping the workspace itself empty) and reclaims a
  `workspace-*` only when its local owner pid is dead (`process.kill(pid, 0)`
  → `ESRCH`; `EPERM` counts as alive), when raw `/proc/<pid>/stat` `starttime`
  ticks differ from the recorded `startTicks` (ticks-to-ticks comparison needs
  no `USER_HZ`/`btime` conversion and is immune to NTP/clock steps; when ticks
  are unknown on either side, a live pid is always KEPT), or when the directory
  has no valid owner record and is older than 24 h. Orphaned regular-file
  `workspace-*.owner.json` sidecars whose directory is already gone, plus stale
  `workspace-*.owner.json.*.tmp` regular files older than 1 h (young temp files
  and symlinks are never touched). `startTicks` is omitted when unknown and only
  an explicit finite number counts as known (`null` never coerces to tick 0).
  Workspaces owned by another hostname (shared data dir) are left untouched. On
  shutdown, `custom-server.js` registers its SIGINT/SIGTERM hook
  (`createShutdownHandler`, which calls `closeMuseCliHost()`) independently of
  `backgroundTokenRefresh` import success, logs category-only `[Shutdown]`
  warnings (validated error name/code, never message bodies) on shutdown
  failures, and a lazy `process.once("exit")` hook removes the workspace
  synchronously. The `"serve"` subcommand is required: without it `muse` starts
  the interactive TUI and exits 0 (`cleanShutdown`) on piped stdio before
  answering `initialize`.
- **Usage read (`usage/read`):** `MuseCliHost.readUsage()` (or `readMuseCliUsage()`)
  calls `client.readUsage()` on the shared host — a query, never a model turn.
- **Sessions:** cached per `connectionId:providerSessionId` (LRU cap 64). Model changes call
  `session.setModel({ modelId })`; evicted (LRU), discarded, or host-closed sessions are released
  with `session.leave({ stop: true })` so loaded transcripts and background work do not leak.
  Discarded/ephemeral sessions are reopened with the full folded text prompt. Turns on one session
  are strictly serialized (`MuseCliSessionEntry.acquire`) until the stream finishes or is
  cancelled, because concurrent same-session turns hang the host.
- **Crash / restart:** `client.closed` or `MuseHostDiedError` invalidates the host and session
  cache; the next request spawns a fresh host.
- **Timeouts & abort:** `MUSE_CLI_STARTUP_TIMEOUT_MS` (default 60s), `MUSE_CLI_CATALOG_TIMEOUT_MS`
  (15s, bounds `model/list` on the shared host — on timeout the wedged host is closed and callers
  fall back to the static catalog or a failed probe), `MUSE_CLI_SHUTDOWN_TIMEOUT_MS` (5s; SDK
  escalates stdin EOF → SIGTERM → SIGKILL), stream stall bound `STREAM_STALL_TIMEOUT_MS` (360s).
  Client disconnect/abort calls `turn.interrupt()`.
- **Security flags (most restrictive posture that serves text):**
  - `--trust-workspace`: prevents an interactive trust prompt; grants no repo rules because the
    workspace is an empty dedicated directory.
  - `--disable-write`: disables Muse's non-shell workspace file writes. Muse's own **read** tool
    stays enabled (needed for normal context gathering), scoped by Muse's workspace guards to
    the dedicated empty non-repo workspace rather than the gateway directory or user repos.
  - `--disable-shell`: disables Muse's workspace shell execution.
  - `--disable-request-user-input` + `capabilities.userInputDialogs: false`: withholds interactive
    questions so a headless turn cannot block waiting for an answer.
  - `--no-session-log`: memory-only sessions; Muse writes no session transcripts.
  - `approvalMode: "denyUnmatched"` with no `onApproval` handler: fail-closed default-deny for
    anything not already disabled.
  - The sandbox is **not** disabled (`--disable-sandbox` is never passed).
  - **Curated child env:** `MuseClient.spawn` `env` replaces the child environment, so 9router
    passes only `buildMuseCliChildEnv()`'s allow-list (`PATH`, `HOME`, `USER`, `LOGNAME`,
    `TMPDIR`/`TEMP`/`TMP`, `LANG`/`LC_*`, `XDG_*`, optional `MUSE_HOME` path, standard proxy vars).
    Provider API keys and tokens from the 9router process are never forwarded to `muse serve`.
  - **Capabilities:** `requestedCapabilities: []`, `userInputDialogs: false`. The SDK itself adds
    `sessionMcp` during `MuseClient.spawn`, but 9router configures no MCP servers on `muse-cli`
    sessions (`config.mcpServers` is never sent).

## Failure modes

| Condition | Result |
| --- | --- |
| Request has `tools`, `tool_choice`, or tool-call/result history | The connection is filtered out as ineligible during selection (`requiresClientTools`), so the request is served by another `muse` connection or waits for one instead of burning an attempt here. A caller that reaches the executor directly still gets HTTP 400 `"tools not supported by muse-cli yet"` before spawning (request-scoped; does not lock the account) |
| Empty text prompt | HTTP 400 `"muse-cli requires a non-empty text prompt"` |
| `muse` missing / not signed in, SDK missing, handshake or `turn/start` failure | HTTP 502 JSON `muse-cli: <cause>` before streaming |
| Mid-turn `terminal: "failed"` or host death after streaming starts | SSE `error` frame (`status: 502`) + `[DONE]`, never a fake `finish_reason: "stop"`; non-streaming clients receive HTTP 502 JSON |
| `model/list` fails or returns no rows | Failure remembered for 60 s (`FAILURE_COOLDOWN_MS`, shared with base `museModels.js`); `/v1/models` and the dashboard fall back to the static `muse` catalog (successful listings are cached for 5 min) |

## Not supported in phase 1

- Client-served tools / MCP tool bridge (phase 2; see blockers above).
- Image, video, or skill input parts (text only).
- Responses `encrypted_content` reasoning replay or hosted server-side tools.
- Multiple distinct Muse CLI profiles in one 9router process (uses the single local CLI login).

## Packaging / Nix note

`@muse-code/sdk` is pinned in `optionalDependencies` and imported lazily; other providers never
load it. `flake.nix` (`9router-bun-dependencies`) pins `outputHash` over `package.json` +
`bun.lock`; it is refreshed via the throttled Nix build (`/srv/infra/scripts/nix-eval-throttled.sh
nix build .#default --no-link -L`). Note that Nix skips rebuilding a fixed-output derivation whose
declared `outputHash` already has a valid store path, so changing `bun.lock` alone reuses the old
`node_modules` until `outputHash` changes. (`bun install` also synced the previously missing
`subset-font` entry in `bun.lock`.)
