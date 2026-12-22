import { describeError } from "../storage/redact";

/** The part of the plugin's Paseo connection a reopen needs. */
export interface ReopenHost {
  agents: { ref(agentId: string): { reload(): Promise<unknown> } };
}

/** `timedOut`: Paseo's client gave up before the daemon answered, so the reopen may still finish. */
export type SessionReopen = { ok: true } | { ok: false; error: string; timedOut: boolean };

/**
 * Reopens an agent's provider session so it picks up a new account: the daemon closes it and opens it
 * again with the current configuration, rerunning the session-open hooks.
 */
export async function reopenSession(paseo: ReopenHost, agentId: string): Promise<SessionReopen> {
  try {
    await paseo.agents.ref(agentId).reload();
    return { ok: true };
  } catch (error) {
    const message = describeError(error);
    return { ok: false, error: message || "Reload failed.", timedOut: STOPPED_WAITING.test(message) };
  }
}

/**
 * The Paseo client's own "no answer in time" (`DAEMON_REQUEST_TIMEOUT`): "Timeout waiting for message
 * (60000ms)" or "No response to refresh_agent_request after 60000ms".
 */
const STOPPED_WAITING = /Timeout waiting for message|No response to \S+ after \d+ ?ms|DAEMON_REQUEST_TIMEOUT/;
