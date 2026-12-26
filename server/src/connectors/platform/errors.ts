export type GatewayErrorCode =
  | "auth_expired"
  | "rate_limited"
  | "not_found"
  | "invalid_input"
  | "provider_error";

export type ConnectorErrorCode =
  | GatewayErrorCode
  | "connector_not_found"
  | "connection_not_found"
  | "connection_limit_reached"
  | "operation_not_allowed"
  | "reconnect_required"
  | "account_policy_rejected"
  | "missing_required_scope"
  | "approval_required"
  | "invalid_action_state"
  | "action_expired"
  | "snapshot_stale"
  | "bulk_limit_exceeded"
  | "invalid_proof"
  | "encryption_not_configured"
  | "gateway_not_configured";

export class ConnectorError extends Error {
  readonly code: ConnectorErrorCode;
  readonly httpStatus: number;
  readonly safeMessage: string;

  constructor(
    code: ConnectorErrorCode,
    safeMessage: string,
    options: { httpStatus?: number; cause?: unknown } = {},
  ) {
    super(safeMessage, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ConnectorError";
    this.code = code;
    this.safeMessage = safeMessage;
    this.httpStatus = options.httpStatus ?? defaultHttpStatus(code);
  }
}

function defaultHttpStatus(code: ConnectorErrorCode): number {
  switch (code) {
    case "connector_not_found":
    case "connection_not_found":
    case "not_found":
      return 404;
    case "invalid_input":
    case "invalid_proof":
    case "account_policy_rejected":
    case "missing_required_scope":
    case "bulk_limit_exceeded":
      return 400;
    case "auth_expired":
    case "reconnect_required":
      return 401;
    case "operation_not_allowed":
    case "approval_required":
      return 403;
    case "connection_limit_reached":
    case "invalid_action_state":
    case "action_expired":
    case "snapshot_stale":
      return 409;
    case "rate_limited":
      return 429;
    case "encryption_not_configured":
    case "gateway_not_configured":
      return 503;
    case "provider_error":
    default:
      return 502;
  }
}
