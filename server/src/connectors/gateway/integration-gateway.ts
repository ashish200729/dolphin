import type {
  ConnectionRef,
  ExecResult,
  GatewayConnectionStatus,
  VendorOperation,
} from "../platform/types.ts";

export const INTEGRATION_GATEWAY = Symbol("INTEGRATION_GATEWAY");

export interface IntegrationGateway {
  readonly vendor: string;

  startConnection(input: {
    userId: string;
    connectorId: string;
    authConfigId: string;
    returnUrl: string;
  }): Promise<{ authorizationUrl: string; vendorConnectionId: string }>;

  completeConnection(input: {
    userId: string;
    proof: string;
  }): Promise<{ vendorConnectionId: string; toolkitSlug?: string }>;

  getConnectionStatus(vendorConnectionId: string): Promise<GatewayConnectionStatus>;

  disconnect(vendorConnectionId: string): Promise<{ revoked: boolean; deleted: boolean }>;

  execute<T = unknown>(
    ref: ConnectionRef,
    op: VendorOperation,
    opts: { kind: "read" | "write" },
  ): Promise<ExecResult<T>>;
}
