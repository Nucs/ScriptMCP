#!/usr/bin/env node
/**
 * Automatic stdio MCP proxy to the shared persistent ScriptMCP host.
 * Usage: node scriptmcp/server/index.mjs
 * SCRIPTMCP_HOME/SCRIPTMCP_PORT select isolated test hosts. Any cwd is supported.
 * Output: stdout contains MCP JSON-RPC only; diagnostic failures go to stderr without secrets/source.
 * Exit: 0 after stdin end or termination signal; 1 when startup/shutdown fails.
 * Closing this process never closes the host or other MCP clients.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DaemonClient } from './daemon-client.mjs';
import { createMcpServer } from './tools.mjs';
import { isEntryPoint } from './entry-point.mjs';

/**
 * Start stdio service and register bounded cleanup for its process lifecycle.
 * @returns {Promise<{bridge:DaemonClient,server:object,close:Function}>} Proxy handles for embedding.
 * @throws {Error} If transport or listener startup fails; initialized resources are closed.
 */
export async function main() {
    const bridge = new DaemonClient();
    const server = createMcpServer(bridge);
    const transport = new StdioServerTransport();
    let closing;
    /**
     * Close the MCP transport and listener once, also removing process handlers.
     * @returns {Promise<void>} Resolves after resources are released.
     */
    function close() {
        if (closing) return closing;
        closing = (async () => {
            process.stdin.off('end', onEnd);
            process.off('SIGINT', onEnd);
            process.off('SIGTERM', onEnd);
            await Promise.all([server.close(), bridge.close()]);
        })();
        return closing;
    }
    /**
     * Trigger cleanup from a process event without logging user data.
     * @returns {void}
     */
    function onEnd() {
        close().catch(() => {
            process.stderr.write('ScriptMCP shutdown failed.\n');
            process.exitCode = 1;
        });
    }
    try {
        await bridge.start();
        process.stdin.once('end', onEnd);
        process.once('SIGINT', onEnd);
        process.once('SIGTERM', onEnd);
        await server.connect(transport);
        return { bridge, server, close };
    } catch (error) {
        await close();
        throw error;
    }
}

// Real paths on both sides: MCP registrations may name this file through a junction to the checkout, and a plain
// import.meta.url/argv[1] comparison would then exit 0 without serving, which a client sees only as a closed pipe.
if (isEntryPoint(import.meta.url)) {
    main().catch(error => {
        process.stderr.write(`ScriptMCP startup failed (${error.code || 'STARTUP_ERROR'}).\n`);
        process.exitCode = 1;
    });
}
