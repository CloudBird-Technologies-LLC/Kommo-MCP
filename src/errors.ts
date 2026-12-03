/**
 * Errors designed so the AI agent understands what happened and how to correct itself.
 * `code` is stable (for n8n / logic); `message` is human-readable and actionable.
 */
export type ErrorCode =
  | "VALIDATION" // the input fails validation
  | "NOT_FOUND" // lead / contact / stage / field does not exist
  | "AMBIGUOUS" // a name matches several entities
  | "POLICY" // the account policy does not allow the action
  | "GUARD_FAILED" // the lead is not in the expected state
  | "CONFLICT" // the value is already set and overwrite was not requested
  | "RATE_LIMITED" // Kommo asked to wait
  | "BLOCKED" // Kommo blocked the IP (403): everything is paused
  | "UNAUTHORIZED" // the account's token is invalid or revoked
  | "KOMMO_ERROR" // Kommo API error
  | "UNCONFIRMED" // the action ran but could not be confirmed
  | "INTERNAL";

export class ToolError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

export function isToolError(e: unknown): e is ToolError {
  return e instanceof ToolError;
}

export function toToolError(e: unknown): ToolError {
  if (isToolError(e)) return e;
  const msg = e instanceof Error ? e.message : String(e);
  return new ToolError("INTERNAL", `Internal error: ${msg}`);
}
