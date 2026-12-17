# Architecture

```mermaid
flowchart LR
    A[MCP client] -->|stdio| P[Node proxy]
    P -->|authenticated RPC| H[Local host]
    H <--> L[Scripts and values]
    H --> G[Local Git history]
    H <-->|WebSocket| C[Chrome extension]
    H <-->|WebSocket| F[Firefox extension]
    N[Firefox native companion] -->|bootstrap| F
    C --> U[Matching pages]
    F --> V[Matching pages]
```

## Host and clients

[`server/index.mjs`](server/index.mjs) starts a stdio proxy per client. [The daemon](server/daemon.mjs) manages the shared library, connected browser profiles and synchronization. A proxy may reconnect to a running host. Closing it leaves the other clients connected. The default listener is on IPv4 loopback. Protect the host credential and keep the local trust boundary intact.

The host checks session [tab claims](server/claims.mjs) before routing actions. A browser profile and document together identify a target. Navigation can invalidate a document while a call is in flight. A transport acknowledgment alone cannot establish that the page accepted input. The [browser API](API.md) explains delivery, verification and ambiguous outcomes.

## One write, multiple profiles

1. An editor, an MCP client or the workspace watcher supplies a source change. [Library code](server/library.mjs) checks identity and revision. [File operations](server/library-files.mjs) journal changes for recovery.
2. The host resolves permitted dependencies, prepares the script and publishes a library generation. Each profile acknowledges the generation it installed.
3. The [extension](extension/background.js) registers matching code through the browser's userscript API. Header metadata controls where, when and with which grants it runs.
4. The dashboard and popup report connection, execution and synchronization state. An open document can still contain an older script until reloaded.

## Browser boundaries

Chrome uses the public manifest key for a stable development ID. Firefox receives a [generated manifest](scripts/firefox-manifest.mjs), a native messaging registration and a separate userscript permission. Both builds include the same editor and runtime. Browser-specific permissions and data flows are covered in [Privacy](PRIVACY.md).

## Build and test

[`scripts/build.mjs`](scripts/build.mjs) packages local source, generates icons and bundles the pinned editor, parser, Primer assets and license notices. CI compares the decompressed entries to both build directories. Browser suites use private profiles, disposable hosts and local fixture pages. See [Contributing](CONTRIBUTING.md) for the checks.
