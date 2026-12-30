import { homedir } from "node:os";
import { describeError, maskProxyInText } from "../storage/redact";

export function describe(error: unknown): string {
  return logLine(error instanceof Error ? error.message : String(error));
}

/** One log line, personal data out: emails/identity keys, home usernames, proxy credentials and secret-shaped values removed, newlines collapsed. Labels can be a full email, so callers redact the whole line, not only error text. */
export function logLine(text: string): string {
  return maskProxyInText(describeError(text.replace(/[\r\n]+/g, " "), homedir()));
}

export function log(message: string, error: unknown): void {
  console.error(logLine(`[Paseo Subscriptions] ${message}`), describe(error));
}
