# Install, update and remove ScriptMCP

Start with the [build and browser setup](../README.md#quick-start). Choose a persistent checkout location before installing. The host runs the Node files from that location.

## Choose a host

| Command | Result |
| --- | --- |
| `npm run host` | Start the local host in this terminal. Stop it with Ctrl+C. |
| `npm run install:host -- -NoRegister` | Install or update the Windows sign-in task, command and Firefox companion. Preserve client registrations. |
| `npm run install:host` | Also add or update the ScriptMCP entry in an existing Codex config and register it with Claude Code if installed. |

The default local endpoint is `127.0.0.1:37373`. All clients share a host. The per-user data directory defaults to `%USERPROFILE%\.scriptmcp`. Keep its contents private. Automatic registration uses LazyMcp when available and otherwise launches Node directly.

### Connect manually

Use the following stdio entry for a checkout in `C:\dev\ScriptMCP`. Change the absolute path to match yours. The host must be reachable from the client.

**Codex** in `~/.codex/config.toml`

```toml
[mcp_servers.scriptmcp]
command = "node"
args = ["C:/dev/ScriptMCP/server/index.mjs"]
```

**Clients that accept JSON** with an `mcpServers` table

```json
{
  "mcpServers": {
    "scriptmcp": {
      "command": "node",
      "args": ["C:/dev/ScriptMCP/server/index.mjs"]
    }
  }
}
```

Restart the client and call `scriptmcp_connection`, then `scriptmcp_profiles`. If there are no profiles, check the extension popup, host status and browser permissions. Keep private profiles and complete tool responses out of public issues.

## Updating

1. Save outstanding edits and keep a private backup of the scripts folder and values.
2. Update the checkout, run `npm ci` and `npm run build`, then restart the host using your original installation command.
3. Reload the unpacked Chrome extension or load the Firefox development build again. Reload the page you want to test. Check the popup version and execution status.

For a stable Chrome directory independent of `dist/`, run `npm run stage:chrome` after each build and load `deployed/chrome` as the unpacked directory. This also synchronizes the workspace instructions. `npm run release` is a local build and staging shortcut. GitHub releases use a [separate process](../RELEASE.md).

## Removal

1. Remove ScriptMCP from each browser. Remove its entry from the MCP clients you configured. For Claude Code this can be done with `claude mcp remove scriptmcp --scope user`.
2. Stop a foreground host with Ctrl+C. For the Windows installation, disable or remove the **ScriptMCP-Host** sign-in task in Task Scheduler and stop the host with `node server/daemon.mjs --stop` from the checkout.
3. For the native companion run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/install-firefox-native.ps1 -Uninstall`. Remove the ScriptMCP bin entry from your user PATH if it was installed.
4. Preserve the user data directory until you have checked your scripts, resources, values and history. Uninstalling the extension alone leaves the host and its files on disk.
