import { HttpException } from "@nestjs/common";

/**
 * - `not_configured`: this server has no key for Composio, or a wrong one.
 * - `not_connected`: the user has not connected the account.
 * - `reconnect`: the account no longer lets us in, so the user has to connect it again.
 * - `not_finished`: the user has not agreed to it yet, or too long ago.
 * - `not_allowed`: we will not do this, whoever asks.
 * - `uncertain`: something was sent or changed, or not. Trying again could do it twice.
 */
export type ConnectorFailure =
  | "not_configured"
  | "not_connected"
  | "reconnect"
  | "not_finished"
  | "not_allowed"
  | "not_found"
  | "invalid"
  | "busy"
  | "unavailable"
  | "uncertain";

const STATUS: Record<ConnectorFailure, number> = {
  not_configured: 503,
  not_connected: 409,
  reconnect: 409,
  not_finished: 409,
  not_allowed: 403,
  not_found: 404,
  invalid: 400,
  busy: 429,
  unavailable: 502,
  uncertain: 502,
};

/** Its message is for the user or the model, so it never says what Composio said about itself. */
export class ConnectorError extends HttpException {
  constructor(
    readonly reason: ConnectorFailure,
    message: string,
    options?: ErrorOptions,
  ) {
    super({ reason, message }, STATUS[reason], options);
  }
}
