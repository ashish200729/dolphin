import { Injectable } from "@nestjs/common";

import { ConnectorError } from "./errors.ts";
import type { ActionHandler, ConnectorDefinition, RoutineDefinition } from "./types.ts";

/**
 * Holds every registered ConnectorDefinition.
 * Shared platform code uses this registry without mentioning any specific connector (such as email).
 */
@Injectable()
export class ConnectorRegistry {
  private readonly definitions = new Map<string, ConnectorDefinition>();

  register(definition: ConnectorDefinition): void {
    this.definitions.set(definition.id, definition);
  }

  get(connectorId: string): ConnectorDefinition | undefined {
    return this.definitions.get(connectorId);
  }

  require(connectorId: string): ConnectorDefinition {
    const def = this.definitions.get(connectorId);
    if (!def) {
      throw new ConnectorError("connector_not_found", `Unknown connector: ${connectorId}`);
    }
    return def;
  }

  list(): ConnectorDefinition[] {
    return [...this.definitions.values()];
  }

  findAction(connectorId: string, actionName: string): ActionHandler | undefined {
    const def = this.definitions.get(connectorId);
    return def?.actions.find((a) => a.action === actionName);
  }

  listRoutines(): { connectorId: string; routine: RoutineDefinition }[] {
    const result: { connectorId: string; routine: RoutineDefinition }[] = [];
    for (const def of this.definitions.values()) {
      for (const routine of def.routines) {
        result.push({ connectorId: def.id, routine });
      }
    }
    return result;
  }
}
