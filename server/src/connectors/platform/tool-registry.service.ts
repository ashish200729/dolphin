import { Inject, Injectable } from "@nestjs/common";

import { ConnectorRegistry } from "./connector-registry.service.ts";
import type { DolphinTool } from "./types.ts";

const VENDOR_NAME_PATTERN = /composio|mcp_|proxy_execute/i;

/**
 * Exposes only Dolphin-owned tools from registered connectors.
 * Guarantees no vendor tool names, meta tools, or vendor URLs leak to the model.
 */
@Injectable()
export class ToolRegistry {
  constructor(@Inject(ConnectorRegistry) private readonly connectors: ConnectorRegistry) {}

  listTools(options: { readOnlyOnly?: boolean } = {}): DolphinTool[] {
    const tools: DolphinTool[] = [];
    for (const def of this.connectors.list()) {
      for (const tool of def.tools) {
        if (options.readOnlyOnly && !tool.readOnly) continue;
        if (VENDOR_NAME_PATTERN.test(tool.name) || VENDOR_NAME_PATTERN.test(tool.description)) {
          throw new Error(`Connector tool "${tool.name}" must not expose vendor names.`);
        }
        tools.push(tool);
      }
    }
    return tools;
  }

  getTool(name: string): DolphinTool | undefined {
    for (const def of this.connectors.list()) {
      const found = def.tools.find((t) => t.name === name);
      if (found) return found;
    }
    return undefined;
  }

  subjectOf(name: string, input: Record<string, unknown>): string | null {
    return this.getTool(name)?.subjectOf?.(input) ?? null;
  }
}
