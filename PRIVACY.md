# Permissions and privacy

ScriptMCP connects a browser extension to a host running on your computer. The default host listens on `127.0.0.1:37373`. You can use the library without an MCP client. The extension still needs the local host to synchronize scripts.

## What can leave the browser

ScriptMCP can send script source, stored values, tab titles and URLs, frame identifiers, execution logs, page contents, screenshots and request metadata to the host. A connected MCP client can receive this information. If the client uses a remote model or service, its own data policy applies. Scripts can make network requests and remote dependencies can contact their source servers.

Firefox declares browsing activity and website content because the host runs outside the browser. A local host does not guarantee that data stays on this computer. Review every script, its dependencies, grants, MCP clients and any additional listeners you configure.

## Why the extension requests permissions

| Permission | Purpose |
| --- | --- |
| Site access, `tabs`, `webNavigation` | Match scripts to pages and identify tabs, frames and navigations. Broad access can include signed-in sites. |
| `userScripts` | Run the code you install. Firefox asks for this permission separately. |
| `storage`, `unlimitedStorage`, `alarms` | Cache profiles, library state and diagnostics and handle background work. |
| `webRequest`, `declarativeNetRequestWithHostAccess` | Observe request metadata for watches and support privileged requests. |
| `cookies`, `downloads`, `notifications`, `clipboardWrite` | Provide the corresponding granted userscript operations. |
| `offscreen` on Chrome | Provide a document for browser operations such as clipboard writes. |
| `nativeMessaging` on Firefox | Contact the installed local companion to bootstrap the host connection. |

## Your controls

- **MCP access** in the popup is shared across profiles. Switching it off stops client access while installed scripts, the editor and file watching continue. Disable a script separately to stop future execution. Reload open pages to remove code already running.
- Native input starts off. The host shares these preferences across connected profiles. When enabled, the default policy asks for each action in the target browser’s popup. The popup shows the origin, selector and action. Denying or letting a request expire cancels it.
- Use a separate browser profile for evaluation. Native input can affect the foreground Windows desktop. Keep the local listener private.
- The default home is `~/.scriptmcp/`. It contains scripts, configuration with a secret token, library state, history, backups and agent files. Browser storage can hold drafts and diagnostics. Screenshots, error stacks, URLs and script values may be sensitive.
- **Save snapshot** stores up to eight backups in this profile’s IndexedDB. These include script source and stored values. Saving a ninth removes the oldest. Delete unwanted snapshots in **Settings → Backups**. Exported backups and activity downloads remain wherever you saved them.
- Removing a script can leave copies in Trash, history, exports or backups. Review retained copies before sharing a device. [Removal](docs/setup.md#removal) describes how to disconnect the host and extension.

Report a suspected data exposure through [private vulnerability reporting](SECURITY.md).
