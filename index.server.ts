import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { PluginHandlerContext, PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import { z } from "zod";
import { ALERT_INTERVAL_MS, AlertSender, dueAlerts, lapsedAlerts } from "./server/alerts";
import { AntigravityAdapter } from "./server/providers/antigravity";
import { ClaudeAdapter } from "./server/providers/claude";
import { CodexAdapter } from "./server/providers/codex";
import { GrokAdapter } from "./server/providers/grok";
import { MuseAdapter } from "./server/providers/muse";
import { PiAdapter } from "./server/providers/pi";
import { AgentChanges } from "./server/routing/agent-changes";
import { CodexModelUnavailable } from "./server/routing/selection";
import { exportBundle, importBundle } from "./server/rpc-account-bundle";
import { moveBeforeLimit } from "./server/rpc-move";
import { deadline } from "./server/runtime/deadline";
import { describe, logLine, Service } from "./server/service";
import { assertAccountsMigrated } from "./server/storage/account-root";
import { dataDir, paseoHome } from "./server/storage/paths";
import { sideBySide } from "./shared/mode";
import { discoverVertex, setPlan } from "./shared/planning";
import { preferences, tileOrder } from "./shared/preferences";
import {
  addApiAccount,
  addAzureAccount,
  addBedrockAccount,
  cancelLogin,
  clearAccountLimit,
  detectBedrockRegion,
  familyAction,
  forkAgent,
  getActivity,
  getState,
  heldConversations,
  importAccount,
  importLocalAuth,
  importPiAccount,
  listBackups,
  migrateClaudeLaunchers,
  openAccountBrowser,
  openBrowserProfile,
  previewRoute,
  redeemReset,
  removeAccount,
  renameAccount,
  resetBrowserProfile,
  restoreBackup,
  saveVertex,
  setAccountEnabled,
  setAccountPriority,
  setAccountProxy,
  setAccountSessionsShared,
  setAgentAccount,
  setClaudeHomesDir,
  setCliLoginsHidden,
  setCodexFastUntil,
  setDefaultAccount,
  setNextAgentAccount,
  setPiHomesDir,
  setQuotaCeiling,
  startLogin,
  submitLoginCode,
  updateApiAccount,
  updateAzureAccount,
  updateBedrockAccount,
} from "./shared/rpc";

// The daemon exposes this API from 0.23.0. The pinned SDK predates the server property.
type DaemonPluginContext = PluginServerContext & { readonly paseo: PluginHandlerContext["paseo"] };

/** How long startup and hooks wait for the saved preferences. */
const PREFERENCES_MS = 5_000;

export default function contribute(server: DaemonPluginContext) {
  if (lstatSync(join(dataDir(), "..", ".migrating"), { throwIfNoEntry: false })) {
    throw new Error("Migration incomplete. Run bun run migrate --resume before installing. See docs/migration.md.");
  }
  const old = join(paseoHome(), "zerosub");
  const entry = lstatSync(old, { throwIfNoEntry: false });
  if (entry && (!entry.isSymbolicLink() || realpathSync(old) !== realpathSync(dataDir()))) {
    throw new Error(
      "Existing ZeroSub data found. Run the Accounts migration before starting this plugin. See docs/migration.md.",
    );
  }
  const service = new Service({
    claude: new ClaudeAdapter(),
    codex: new CodexAdapter(),
    pi: new PiAdapter(),
    grok: new GrokAdapter(),
    antigravity: new AntigravityAdapter(),
    muse: new MuseAdapter(),
  });
  if (!sideBySide) service.attach(server.paseo);

  server.registerSettings(tileOrder);
  if (!sideBySide) assertAccountsMigrated(paseoHome());
  const settings = server.registerSettings(preferences);
  const applySettings = (state: PluginSettingsState<typeof preferences.schema>) => {
    if (state.status === "ready") service.setPreferences(state.values);
  };
  // The defaults switch accounts on their own, so nothing acts before the saved preferences are read.
  // Paseo waits for hooks: past the deadline the defaults apply until the read finishes.
  const ready = deadline(settings.read().then(applySettings), PREFERENCES_MS, "Paseo took too long").catch(
    (error: unknown) => console.error("[Accounts] could not read preferences", describe(error)),
  );
  const stopSettings = settings.subscribe(applySettings);

  void ready
    .then(() => service.start())
    .catch((error: unknown) => console.error("[Accounts] startup failed; trying again in 30 s", describe(error)));

  if (!sideBySide) {
    // Routing must never break or stall an agent: on error or timeout (Paseo fails a hook after 30s)
    // the session opens on its usual login, and routing is told so it records no account it never used.
    server.addHook("agent.open.before", async ({ request }, context) => {
      const late = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const tooLong = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          console.error(logLine(`[Accounts] routing ${request.agentId} took too long; using the default login`));
          late.abort();
          resolve(undefined);
        }, 15_000);
      });
      try {
        return await Promise.race([ready.then(() => service.onSessionOpen(request, context, late.signal)), tooLong]);
      } catch (error) {
        if (error instanceof CodexModelUnavailable) throw error;
        console.error(
          logLine(`[Accounts] could not route ${request.agentId}; using the default login`),
          describe(error),
        );
        return undefined;
      } finally {
        clearTimeout(timer);
      }
    });

    // Check a new agent's model, and set an eligible new Codex agent's speed.
    // On error the request goes on unchanged.
    server.addHook("agent.create.before", async ({ request }, context) => {
      try {
        await ready;
        return await service.onAgentCreate(request, context);
      } catch (error) {
        if (error instanceof CodexModelUnavailable) throw error;
        console.error("[Accounts] could not prepare a new agent's options", describe(error));
        return undefined;
      }
    });

    server.addHook("agent.turn.before", async (event) => {
      void service
        .onTurnStarted({ ...event.agent, turnId: event.turnId }, { paseo: server.paseo })
        .catch((error: unknown) => {
          console.error(logLine(`[Accounts] turn start for ${event.agent.id} failed`), describe(error));
        });
    });

    // Failover can outlast a hook invocation, so it runs in the background.
    server.addHook("agent.turn.after", async (event) => {
      void ready
        .then(() => service.onTurnEnded(event, { paseo: server.paseo }))
        .catch((error: unknown) => {
          console.error(logLine(`[Accounts] failover for ${event.agent.id} failed`), describe(error));
        });
    });
    // A new agent is in the next state the app reads, so its composer shows its account at once.
    server.addHook("agent.create.after", async () => {
      service.onAgentCreated();
    });
    server.addHook("agent.archive.after", async (event) => {
      void service.onAgentArchived(event.agent.id).catch((error: unknown) => {
        console.error(logLine(`[Accounts] archiving ${event.agent.id} failed`), describe(error));
      });
    });
    server.addHook("agent.close.after", async (event) => {
      void service.onAgentClosed(event.agent.id).catch((error: unknown) => {
        console.error(logLine(`[Accounts] closing ${event.agent.id} failed`), describe(error));
      });
    });
  }
  server.handle(saveVertex, (input) => service.saveVertex(input));
  server.handle(discoverVertex, (input) => service.discoverVertex(input));
  server.handle(setPlan, async ({ accountId, plan }) => {
    await service.setPlan(accountId, plan);
    return { ok: true as const };
  });
  const usageAccountId = z.string();
  server.registerUsageSource({
    id: "accounts",
    label: "Accounts",
    input: usageAccountId,
    discover: async (scope) => (scope.kind === "global" ? service.managedUsageAccounts() : []),
    async fetch(input) {
      const usage = service.cachedUsage(usageAccountId.parse(input));
      if (!usage?.windows.length) return { status: "error", error: usage?.error ?? "Waiting for a usage reading." };
      return {
        status: "available",
        observedAt: usage.fetchedAt,
        windows: usage.windows.map(({ id, label, usedPercent, resetsAt }) => ({
          id,
          label,
          usedPct: usedPercent,
          resetsAt,
        })),
      };
    },
  });
  server.handle(previewRoute, ({ family, model, unavailable }) => service.previewRoute(family, model, unavailable));
  const changes = new AgentChanges();
  server.handle(getState, async ({ refreshUsage, accountId, family, agentsSince }, { paseo }) => {
    await ready;
    return service.view(paseo, refreshUsage, accountId, agentsSince, changes, family);
  });
  server.handle(getActivity, async ({ limit }) => ({ events: service.getActivity(limit) }));
  if (!sideBySide)
    server.handle(familyAction, async ({ family, action }, { paseo }) => ({
      ok: true as const,
      ...(await service.familyAction(paseo, family, action)),
    }));
  server.handle(listBackups, async () => ({ backups: await service.listBackups() }));
  if (!sideBySide)
    server.handle(restoreBackup, async ({ name }, { paseo }) => ({
      ok: true as const,
      ...(await service.restoreBackup(paseo, name)),
    }));
  server.handle(startLogin, ({ family, method, accountId, proxy, shareSessions, scope, useInAppBrowser }) =>
    service.startLogin(family, method, accountId, proxy, shareSessions, scope, useInAppBrowser),
  );
  server.handle(submitLoginCode, ({ loginId, code }) => service.submitCode(loginId, code));
  server.handle(cancelLogin, ({ loginId }) => service.cancelLogin(loginId));
  server.handle(setQuotaCeiling, async ({ accountId, windowId, percent }) => {
    await service.setQuotaCeiling(accountId, windowId, percent);
    return { ok: true as const };
  });
  server.handle(setAccountPriority, async ({ accountId, priority, weight, excludedModels }) => {
    await service.setPriority(accountId, priority, weight, excludedModels);
    return { ok: true as const };
  });
  server.handle(setCodexFastUntil, async ({ accountId, until, zone }) => {
    await service.setCodexFastUntil(accountId, until, zone);
    return { ok: true as const };
  });
  server.handle(renameAccount, async ({ accountId, label }) => {
    await service.rename(accountId, label);
    return { ok: true as const };
  });
  if (!sideBySide)
    server.handle(removeAccount, async ({ accountId, signOut, archive }, { paseo }) => {
      const { affected, moves, archived } = await service.remove(paseo, accountId, signOut === true, archive ?? []);
      return { ok: true as const, movedAgents: affected, moves, archived };
    });
  if (!sideBySide)
    server.handle(heldConversations, async ({ accountId }, { paseo }) => ({
      conversations: await service.heldConversations(paseo, accountId),
    }));
  if (!sideBySide)
    server.handle(setNextAgentAccount, ({ accountId, enabled }) => service.setNextAgent(accountId, enabled));
  if (!sideBySide) server.handle(setDefaultAccount, ({ accountId }, { paseo }) => service.setDefault(paseo, accountId));
  server.handle(clearAccountLimit, async ({ accountId }) => {
    await service.clearLimit(accountId);
    return { ok: true as const };
  });
  if (!sideBySide)
    server.handle(redeemReset, ({ accountId, agentId }, { paseo }) => service.redeem(paseo, accountId, agentId));
  if (!sideBySide)
    server.handle(setAgentAccount, ({ agentId, accountId, allowLimited }, { paseo }) =>
      service.setAgentAccount(paseo, agentId, accountId, { allowLimited: allowLimited === true }),
    );
  if (!sideBySide)
    server.handle(moveBeforeLimit, ({ agentId, accountId, stopBackgroundWork }, { paseo }) =>
      service.moveBeforeLimit(paseo, agentId, accountId, { stopBackgroundWork }),
    );
  if (!sideBySide)
    server.handle(forkAgent, ({ agentId, destination }, { paseo }) => service.forkAgent(paseo, agentId, destination));
  if (!sideBySide)
    server.handle(setCliLoginsHidden, ({ hidden }, { paseo }) => service.setCliLoginsHidden(paseo, hidden));
  if (!sideBySide)
    server.handle(setAccountEnabled, ({ accountId, enabled }, { paseo }) =>
      service.setAccountEnabled(paseo, accountId, enabled),
    );
  server.handle(addApiAccount, async (input) => ({ accountId: await service.addApiAccount(input) }));
  server.handle(updateApiAccount, async ({ accountId, ...input }) => {
    await service.updateApiAccount(accountId, input);
    return { ok: true as const };
  });
  server.handle(addAzureAccount, (input) => service.addAzureAccount(input));
  server.handle(updateAzureAccount, async ({ accountId, ...input }) => ({
    ok: true as const,
    ...(await service.updateAzureAccount(accountId, input)),
  }));
  server.handle(addBedrockAccount, (input) => service.addBedrockAccount(input));
  server.handle(updateBedrockAccount, async ({ accountId, ...input }) => ({
    ok: true as const,
    ...(await service.updateBedrockAccount(accountId, input)),
  }));
  server.handle(detectBedrockRegion, () => service.detectBedrockRegion());
  server.handle(setAccountProxy, async ({ accountId, proxy }) => ({
    ok: true as const,
    proxy: await service.setProxy(accountId, proxy),
  }));
  server.handle(setAccountSessionsShared, async ({ accountId, shared }) => ({
    ok: true as const,
    shared: await service.setSessionsShared(accountId, shared),
  }));
  server.handle(openAccountBrowser, async ({ accountId, url }) => {
    return service.openAccountBrowser(accountId, url);
  });
  if (!sideBySide)
    server.handle(importLocalAuth, async () => {
      return { accountId: await service.importLocalAuth() };
    });
  server.handle(exportBundle, async ({ accountId }) => {
    return service.exportBundle(accountId).catch(() => {
      throw new Error("Could not export the account. Close its browser and retry with an isolated subscription.");
    });
  });
  if (!sideBySide)
    server.handle(importBundle, async ({ bundle, overwrite }) => {
      return { accountId: await service.importBundle(bundle, overwrite === true) };
    });
  server.handle(openBrowserProfile, ({ accountId, create }) => service.openBrowserProfile(accountId, create === true));
  server.handle(resetBrowserProfile, ({ accountId }) => service.resetBrowserProfile(accountId));
  if (!sideBySide)
    server.handle(migrateClaudeLaunchers, async () => {
      await service.migrateClaudeLaunchers();
      return { ok: true as const };
    });

  if (!sideBySide)
    server.handle(setClaudeHomesDir, async ({ dir }) => ({
      ok: true as const,
      ...(await service.setClaudeHomesDir(dir)),
    }));
  if (!sideBySide) server.handle(importAccount, async ({ path }) => ({ accountId: await service.importAccount(path) }));
  if (!sideBySide)
    server.handle(setPiHomesDir, async ({ dir }) => ({ ok: true as const, ...(await service.setPiHomesDir(dir)) }));
  if (!sideBySide)
    server.handle(importPiAccount, async ({ path }) => ({ accountId: await service.importPiAccount(path) }));

  // Proactive alerts: checked every five minutes after startup.
  const alerts = new AlertSender(server.notifications);
  const checkAlerts = async () => {
    const inputs = await service.alertInputs();
    if (!inputs) return;
    const { accounts, prefs } = inputs;
    const now = Date.now();
    await alerts.send(dueAlerts(accounts, prefs, now), now, lapsedAlerts(accounts, prefs));
  };
  const alertTimer = sideBySide
    ? undefined
    : setInterval(() => {
        void checkAlerts().catch((error: unknown) => console.error("[Accounts] usage alerts failed", describe(error)));
      }, ALERT_INTERVAL_MS);

  return async () => {
    clearInterval(alertTimer);
    try {
      await stopSettings();
    } finally {
      await service.stop();
    }
  };
}
