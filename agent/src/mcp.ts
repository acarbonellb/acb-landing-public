import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describeError, logEvent } from "./log";
import { ToolInputError, type Toolset } from "./tools";

export const serverInfo = { name: "albertocarbonell-portfolio", version: "0.1.0" };

/** What a caller gets when a tool hits a bug: the error itself is only logged. */
const internalErrorMessage = "Something went wrong on the server. Please try again later.";

const toolError = (message: string) => ({
  isError: true,
  content: [{ type: "text" as const, text: message }],
});

/**
 * An MCP server exposing every tool of the toolset. Read-only and public:
 * tools are annotated as such and never touch anything but the content.
 */
export function createMcpServer(toolset: Toolset): McpServer {
  const server = new McpServer(serverInfo, {
    instructions:
      "Tools that answer questions about Alberto Carbonell, a senior software engineer: profile, work experience, agent projects, tech stack and contact details.",
  });

  for (const tool of toolset.list()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      (args) => {
        // Caught here because the SDK would log nothing and send the caller
        // the error's own message.
        try {
          const output = toolset.call(tool.name, args);
          return {
            structuredContent: output,
            content: [{ type: "text", text: JSON.stringify(output) }],
          };
        } catch (error) {
          if (error instanceof ToolInputError) return toolError(error.message);
          logEvent("ERROR", "mcp_tool_failed", "A tool failed over MCP", {
            tool: tool.name,
            error: describeError(error),
            stack: error instanceof Error ? error.stack : undefined,
          });
          return toolError(internalErrorMessage);
        }
      },
    );
  }

  return server;
}
