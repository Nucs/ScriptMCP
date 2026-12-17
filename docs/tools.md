# MCP tool guide

A single host can serve multiple browser profiles and multiple stdio clients. Start with a read operation and select a specific profile and document before changing a page. See the [browser API](../API.md) for parameters, return values and error codes.

## Find a page and verify a change

1. Call `scriptmcp_connection` and `scriptmcp_status` to check availability and limits. Use `scriptmcp_profiles` to verify the target browser has synchronized.
2. Call `scriptmcp_tabs` to identify the profile, tab and top document. A tab ID alone can refer to different tabs in different profiles.
3. Use `scriptmcp_interact` with `action: "inspect"` and a CSS selector. Check visibility, editability, pointer reachability and focus. Keep the returned document identity for the action.
4. Specify an expected result when sending input. Check `verified`, the final state and the number of characters accepted. If the connection drops, inspect the page again before deciding whether to retry.

Native input starts off. Enable the required devices in **Settings → Native input**. With confirmation on, approve the action from the extension popup in the target tab within 25 seconds. Windows native input operates on the foreground desktop. Keep the selected page in front and avoid concurrent input. A headless session can exercise DOM actions but cannot establish that a physical input event was delivered.

| Task | Tools |
| --- | --- |
| Coordinate sessions | `scriptmcp_claim` |
| Load a URL or select a tab | `scriptmcp_navigate`, `scriptmcp_activate` |
| Run a page function or follow a long-running operation | `scriptmcp_evaluate`, `scriptmcp_job` |
| Check the viewport or request metadata | `scriptmcp_screenshot`, `scriptmcp_network` |
| Review logs and execution records | `scriptmcp_logs`, `scriptmcp_executions` |

## Manage the shared library

Source and value changes have separate revision counters. Re-read the current record after a conflict. Following an uncertain create, compare the name, namespace and source hash before sending another request.

| Tools | Required checks |
| --- | --- |
| `scriptmcp_list`, `scriptmcp_get` | Find the script and read its current source, revision and hash. |
| `scriptmcp_create` | Supply the complete source. Check the name and namespace against active scripts and Trash first. |
| `scriptmcp_update`, `scriptmcp_rename`, `scriptmcp_set_enabled` | Pass the ID and current source revision as `expectedRevision`. |
| `scriptmcp_delete`, `scriptmcp_restore`, `scriptmcp_purge` | Check the source revision. Purge permanently removes the record. |
| `scriptmcp_get_values`, `scriptmcp_set_values` | Use `valuesRevision` as the setter's `expectedRevision`. |
| `scriptmcp_export`, `scriptmcp_import` | Keep the versioned source and value backup private. Back up local modules and assets separately. |
| `scriptmcp_history_status`, `scriptmcp_history`, `scriptmcp_history_get`, `scriptmcp_history_diff` | Check Git availability, list versions and compare sources. |
| `scriptmcp_history_restore` | Check the source revision. Restore writes a new version and leaves stored values alone. |

For large results, check `agentScratch` in the status response. The [file API](../API.md#working-with-files-in-agentscratch) provides paths, hashes and size limits.
