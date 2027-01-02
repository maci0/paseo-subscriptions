import { type PluginSurfaceProps, useHosts, useSettings } from "@getpaseo/plugin/client";
import {
  Modal,
  ProviderIcon,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  type ComponentProps,
  type Dispatch,
  memo,
  type ReactNode,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { Animated, Platform, Pressable, ScrollView, Text, View, type ViewStyle } from "react-native";
import { codexFastLive } from "../../shared/codex-fast-date";
import {
  accountSubtitle,
  creditsLeft,
  describeReopen,
  formatAge,
  formatCredits,
  formatDay,
  formatExtraUsage,
  formatPercent,
  formatPlan,
  formatResetIn,
  isDisabled,
  limitSummary,
  shownAccounts,
  staleNotice,
  usesApiKey,
} from "../../shared/format";
import { sideBySide } from "../../shared/mode";
import {
  type AccountView,
  type ActivityEvent,
  ExcludedModelsSchema,
  FAMILY_LABEL,
  type Family,
  type StateView,
  shownFamilies,
} from "../../shared/model";
import { nextActions } from "../../shared/planning";
import { tileOrder } from "../../shared/preferences";
import {
  clearAccountLimit,
  familyAction,
  getActivity,
  heldConversations,
  importLocalAuth,
  openAccountBrowser,
  openBrowserProfile,
  removeAccount,
  renameAccount,
  resetBrowserProfile,
  setAccountEnabled,
  setAccountPriority,
  setAccountSessionsShared,
  setDefaultAccount,
  setNextAgentAccount,
  setQuotaCeiling,
} from "../../shared/rpc";
import { firstGrapheme } from "../../shared/text";
import { NUMERALS, quotaColor, quotaPalette } from "../colors";
import { useMinute } from "../minute";
import { ResetConfirm, redeemToast, resetBadge } from "../reset-confirm";
import { PreferencesScreen } from "../settings/settings-screen";
import { describe, stoppedWaiting, useShown, useStore, VISIBLE_POLL_MS, type ZeroSubStore } from "../store";
import {
  AlertText,
  Badge,
  Button,
  Card,
  ErrorText,
  focusRing,
  focusVisible,
  Icon,
  IconButton,
  iconEdge,
  Note,
  PRETTY,
  RADIUS,
  ROW,
  targetSize,
  UsageBar,
  useText,
} from "../ui";
import { AddAccountModal } from "./add-account";
import { ApiAccountModal } from "./api-account";
import { ApiUsage, billingLine } from "./api-price-form";
import { AzureAccountModal, azureCardDetails } from "./azure-account";
import { BedrockAccountModal, bedrockCardDetails } from "./bedrock-account";
import {
  type CardActionKey,
  cardActions,
  cardDetails,
  conversationsMove,
  joinDetails,
  offersSignOut,
  openAiCardDetails,
  removeText,
  splitCardActions,
} from "./card-actions";
import { CodexFastModal } from "./codex-fast";
import {
  AccountRow,
  type Display,
  DisplayControls,
  filterEmptyText,
  filterLabels,
  initialDisplay,
  RoutePreview,
  selectionLabel,
  TableHeader,
} from "./dashboard";
import { Field, formActions, useSave, useTextInput } from "./form";
import { metrics, poolHealth, sortedAccounts, windowElapsed } from "./metrics";
import { PaceSection } from "./pace";
import { AddPiAccountModal, HomesHint, PiSectionNotes, ProxyModal, piCardDetails, ShellHint } from "./pi-accounts";
import { AccountPlan, type PlanDraft, Planning } from "./planning";
import { useTileDrag } from "./tile-drag";
import { VertexAccountForm } from "./vertex-account";

type Theme = PluginSurfaceProps["theme"];

function matchesFilter(account: AccountView, filter: Display["filter"]) {
  return isDisabled(account) ? filter === "disabled" : account.status === filter;
}

export function AccountsSurface(props: PluginSurfaceProps & { store: ZeroSubStore }) {
  const { theme, layout, host, store } = props;
  const { state, error, updatedAt } = useStore(store);
  useMinute();
  const toast = useToast();
  const text = useText(theme);
  const [size, setSize] = useState<"wide" | "compact" | "narrow">("wide");
  const compact = layout.compact || size !== "wide";
  const narrow = size === "narrow";
  const [adding, setAdding] = useState<{ family: Family; accountId?: string; scope?: string } | null>(null);
  const [dismissedAuth, setDismissedAuth] = useState<string>();
  const { saving: importingAuth, error: importError, save: importAuth } = useSave(store);
  const existingAuth = state?.importableAuth?.[0];
  const authKey = existingAuth && `${host.id}:${existingAuth.label}`;
  const [refreshing, setRefreshing] = useState(false);
  const refreshUsage = useCallback(async () => {
    setRefreshing(true);
    await store.refresh({ refreshUsage: true });
    setRefreshing(false);
  }, [store]);
  // Paseo's host picker switches between per-host plugin instances and accounts.
  const hosts = useHosts();
  const multiHost = hosts.length > 1;
  const hostStatus = hosts.find((entry) => entry.serverId === host.id)?.status;
  const offline = hostStatus !== undefined && hostStatus !== "online";
  // Refresh usage while the screen is open.
  useEffect(() => store.watch(VISIBLE_POLL_MS), [store]);

  const tiles = useSettings(tileOrder);
  const [draft, setDraft] = useState<Partial<Record<Family, string[]>>>();
  const order = draft ?? (tiles.status === "ready" ? tiles.values : {});
  const [options, setDisplay] = useState<Display>();
  const display: Display =
    options ?? (Object.keys(order).length ? { ...initialDisplay, sort: "custom" } : initialDisplay);
  const reorder = async (family: Family, ids: string[]) => {
    if (tiles.status !== "ready" || tiles.saving || draft) return;
    const next = { ...order, [family]: ids };
    const nextDisplay: Display = { ...display, sort: "custom" };
    setDraft(next);
    setDisplay(nextDisplay);
    const saved = await tiles.save(next, tiles.revision);
    setDraft(undefined);
    if (!saved) {
      setDisplay((current) => (current === nextDisplay ? options : current));
      toast.error("Couldn't save the account order. Try again.");
      await tiles.reload();
    }
  };
  const [panel, setPanel] = useState<"display" | "settings" | "plan" | "activity" | null>(null);
  // Keep settings drafts when another toolbar panel takes focus.
  const [visitedSettings, setVisitedSettings] = useState(false);
  const togglePanel = (name: NonNullable<typeof panel>) => {
    if (name === "settings") setVisitedSettings(true);
    setPanel(panel === name ? null : name);
  };
  const displayOpen = panel === "display";
  const settingsOpen = panel === "settings";
  const planningOpen = panel === "plan";
  const activityOpen = panel === "activity";
  const accounts = state ? shownAccounts(state) : [];
  const actions = state && planningOpen ? nextActions(accounts, Date.now()) : null;
  const actionCount = actions?.length ?? (state ? nextActions(accounts, Date.now(), true) : 0);
  const planningLabel = `Planning and Vertex AI${actionCount ? `, ${actionCount} next action${actionCount === 1 ? "" : "s"}` : ""}`;
  const families = shownFamilies(accounts);
  const filtered = display.filter !== "all";
  /** Accounts whose cards have a form open: they stay shown when they stop matching the filter. */
  const [held, setHeld] = useState<readonly string[]>([]);
  const groups = state
    ? families
        .map((family) => ({
          family,
          accounts: accounts.filter((a) => a.family === family),
        }))
        .filter(
          (group) => !filtered || group.accounts.some((a) => held.includes(a.id) || matchesFilter(a, display.filter)),
        )
    : [];
  let ready = 0;
  if (state) {
    for (const account of accounts) if (account.status === "ready" && !isDisabled(account)) ready++;
  }
  // Let toolbar hints escape the web View stacking context without covering provider hints.
  // Web-only `zIndex: auto`; RN's ViewStyle types zIndex as number (string does not overlap it).
  const toolbarLayer: ViewStyle["zIndex"] =
    Platform.OS === "web" ? ("auto" as unknown as ViewStyle["zIndex"]) : undefined;
  const summary =
    state && accounts.length > 0 ? (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon
          name={ready ? "CircleCheck" : "CircleAlert"}
          size={14}
          color={ready ? theme.colors.statusSuccess : theme.colors.statusWarning}
        />
        <Text style={[text.muted, { flexShrink: 1 }]}>
          {ready} of {accounts.length} ready ·{" "}
          {state.autoSwitch
            ? state.autoContinue
              ? "auto-switch and resume"
              : "pause after switching"
            : "manual switching"}
          {multiHost ? ` · ${host.label}` : ""}
        </Text>
      </View>
    ) : null;
  return (
    <View
      style={{ flex: 1, backgroundColor: theme.colors.surface0, ...PRETTY }}
      onLayout={(event) => {
        const width = event.nativeEvent.layout.width;
        setSize(width < targetSize(30) * 4 + 200 ? "narrow" : width < 620 ? "compact" : "wide");
      }}
    >
      <ScrollView
        contentContainerStyle={{
          padding: narrow ? 8 : compact ? 12 : 16,
          gap: compact ? 12 : 16,
          maxWidth: 1240,
          width: "100%",
          alignSelf: "center",
        }}
      >
        <View style={{ gap: 8, zIndex: toolbarLayer }}>
          <View
            style={{
              ...iconEdge(),
              zIndex: toolbarLayer,
              flexDirection: "row",
              alignItems: "center",
              gap: narrow ? 0 : 4,
            }}
          >
            <Text
              style={[text.title, { flex: compact ? 1 : undefined, fontSize: narrow ? 15 : text.title.fontSize }]}
              accessibilityRole="header"
            >
              Accounts
            </Text>
            {!compact ? <View style={{ flex: 1, marginLeft: 8 }}>{summary}</View> : null}
            {state && narrow ? (
              <IconButton
                theme={theme}
                icon={planningOpen ? "X" : "CalendarDays"}
                label={planningOpen ? "Close planning" : planningLabel}
                expanded={planningOpen}
                tooltipPlacement="bottom"
                onPress={() => togglePanel("plan")}
              />
            ) : state ? (
              <Button
                theme={theme}
                icon={planningOpen ? "X" : "CalendarDays"}
                label={actionCount ? `Plan (${actionCount})` : "Plan"}
                accessibilityLabel={planningOpen ? "Close planning" : planningLabel}
                expanded={planningOpen}
                size="small"
                tooltip={planningOpen ? "Close planning" : "Renewals, next actions and Vertex AI"}
                tooltipAlign="center"
                tooltipPlacement="bottom"
                onPress={() => togglePanel("plan")}
              />
            ) : null}
            {state ? (
              <IconButton
                theme={theme}
                icon={activityOpen ? "X" : "Activity"}
                label={activityOpen ? "Close activity" : "Routing activity"}
                expanded={activityOpen}
                tooltip={activityOpen ? undefined : "Recent routes, switches and limits"}
                tooltipPlacement="bottom"
                onPress={() => togglePanel("activity")}
              />
            ) : null}
            {state ? (
              <IconButton
                theme={theme}
                icon={displayOpen ? "X" : "ListFilter"}
                label={displayOpen ? "Close display options" : "Account display"}
                expanded={displayOpen}
                tooltip={displayOpen ? undefined : "Layout, sorting and filters"}
                tooltipPlacement="bottom"
                onPress={() => togglePanel("display")}
              />
            ) : null}
            <IconButton
              theme={theme}
              icon={settingsOpen ? "X" : "SlidersHorizontal"}
              label={settingsOpen ? "Close account settings" : "Account settings"}
              expanded={settingsOpen}
              tooltip={settingsOpen ? undefined : "Limits, paid fallback, resume and setup"}
              tooltipAlign="end"
              tooltipPlacement="bottom"
              onPress={() => togglePanel("settings")}
            />
            {state ? (
              <IconButton
                theme={theme}
                icon="RefreshCw"
                label="Refresh usage"
                tooltip="Refresh all accounts"
                tooltipAlign="end"
                tooltipPlacement="bottom"
                disabled={offline}
                busy={refreshing}
                onPress={() => void refreshUsage()}
              />
            ) : null}
          </View>
          {compact ? summary : null}
        </View>
        {sideBySide ? (
          <Text style={text.small}>
            Preview · Subscriptions still routes agents. Sign in here to test a separate account.
          </Text>
        ) : null}
        {existingAuth && authKey !== dismissedAuth ? (
          <View style={{ gap: 8, padding: 12, borderRadius: 8, backgroundColor: theme.colors.surface0 }}>
            <Text style={text.muted}>
              Found existing Claude login ({existingAuth.label}). Import into Subscriptions.
            </Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button
                theme={theme}
                size="small"
                label="Import Auth"
                busy={importingAuth}
                disabled={offline}
                onPress={() => void importAuth(() => store.rpc(importLocalAuth, {}))}
              />
              <Button theme={theme} size="small" label="Dismiss" onPress={() => setDismissedAuth(authKey)} />
            </View>
            {importError ? <Text style={text.muted}>{importError}</Text> : null}
          </View>
        ) : null}
        {activityOpen ? <ActivityPanel theme={theme} store={store} /> : null}
        {displayOpen ? (
          <DisplayControls display={display} change={setDisplay} store={store} state={state} accounts={accounts} />
        ) : filtered && groups.length ? (
          <View style={ROW}>
            <Button
              theme={theme}
              size="small"
              icon="X"
              label={`${filterLabels[display.filter]} only · show all`}
              onPress={() => setDisplay({ ...display, filter: "all" })}
            />
          </View>
        ) : null}
        {settingsOpen && state?.unclaimedHomes?.length ? (
          <Card theme={theme}>
            <Text style={text.strong}>Unlinked account folders at startup</Text>
            <Text style={text.muted}>
              Check backups before restoring a missing account. These folders were left intact.
            </Text>
            <Text selectable style={text.small}>
              {state.unclaimedHomes.join("\n")}
            </Text>
          </Card>
        ) : null}
        {visitedSettings ? (
          <View key={host.id} style={{ display: settingsOpen ? "flex" : "none", marginBottom: -24 }}>
            <PreferencesScreen theme={theme} host={host} store={store} />
          </View>
        ) : null}

        {offline || (error && !state) ? (
          <Notice theme={theme} tone="danger" onRetry={() => void store.refresh()}>
            {offline
              ? `Can't reach ${host.label}. ${state ? "Showing the last saved accounts." : "Accounts appear when the host reconnects."}`
              : `Couldn't load accounts: ${error}`}
          </Notice>
        ) : null}

        {/* The daemon stopped answering, or answered with an error: say how old what's shown is. */}
        {error && state && !offline ? (
          <Notice theme={theme} onRetry={() => void store.refresh()}>
            {staleNotice(updatedAt, error)}
          </Notice>
        ) : null}

        {actions ? <Planning theme={theme} store={store} actions={actions} accounts={accounts} /> : null}
        {state?.warnings.map((warning) => (
          <Notice theme={theme} key={warning}>
            {warning}
          </Notice>
        ))}

        {!state && !error && !offline ? (
          <Text accessibilityLiveRegion="polite" style={text.muted}>
            Loading accounts…
          </Text>
        ) : null}

        {state && !offline && !error && !filtered && !accounts.length ? (
          <Text style={text.muted}>Choose Add beside a provider to connect your first account.</Text>
        ) : null}
        {state && filtered && !groups.length ? (
          <View style={{ gap: 8 }}>
            <Text style={text.muted}>
              {filterEmptyText(display.filter)}
              {accounts.length ? null : " Choose Add beside a provider to connect one."}
            </Text>
            {accounts.length ? (
              <View style={ROW}>
                <Button
                  theme={theme}
                  size="small"
                  icon="X"
                  label="Show all accounts"
                  onPress={() => setDisplay({ ...display, filter: "all" })}
                />
              </View>
            ) : null}
          </View>
        ) : null}
        {state
          ? groups.map(({ family, accounts }) => (
              <FamilySection
                key={family}
                family={family}
                order={order[family]}
                reorder={tiles.status === "ready" && !offline ? reorder : undefined}
                display={display}
                held={held}
                onHold={setHeld}
                accounts={accounts}
                state={state}
                theme={theme}
                compact={compact}
                store={store}
                onAdd={() => setAdding({ family })}
                onSignIn={(account, scope) => setAdding({ family, accountId: account.id, scope })}
              />
            ))
          : null}
      </ScrollView>

      {adding?.family === "pi" ? (
        <AddPiAccountModal theme={theme} store={store} onClose={() => setAdding(null)} />
      ) : adding ? (
        <AddAccountModal
          theme={theme}
          layout={layout}
          host={host}
          multiHost={multiHost}
          store={store}
          family={adding.family}
          accountId={adding.accountId}
          scope={adding.scope}
          onClose={() => setAdding(null)}
        />
      ) : null}
    </View>
  );
}

const ACTIVITY_LABEL: Record<ActivityEvent["kind"], string> = {
  route: "Route",
  switch: "Switch",
  limit: "Limit",
  reset: "Reset",
  fallback: "Fallback",
};

function ActivityPanel({ theme, store }: { theme: Theme; store: ZeroSubStore }) {
  const text = useText(theme);
  const shown = useShown();
  const [events, setEvents] = useState<ActivityEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await store.rpc(getActivity, { limit: 50 });
      if (shown.current) setEvents(result.events);
    } catch (err) {
      if (shown.current) setError(describe(err));
    } finally {
      if (shown.current) setLoading(false);
    }
  }, [store, shown]);
  useEffect(() => {
    void load();
  }, [load]);
  const now = Date.now();
  return (
    <Card theme={theme}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={text.strong}>Routing activity</Text>
        <IconButton
          theme={theme}
          icon="RefreshCw"
          label="Refresh activity"
          busy={loading}
          onPress={() => void load()}
        />
      </View>
      {error ? <ErrorText theme={theme} error={error} /> : null}
      {!events && loading ? <Text style={text.muted}>Loading…</Text> : null}
      {events && !events.length ? <Text style={text.muted}>No recent routing events.</Text> : null}
      {events?.length ? (
        <View style={{ gap: 6 }}>
          {events.map((event) => {
            const target = event.fromLabel
              ? `${event.fromLabel} → ${event.accountLabel ?? "none"}`
              : (event.accountLabel ?? "");
            const detail = [FAMILY_LABEL[event.family], target, event.reason].filter(Boolean).join(" · ");
            return (
              <View key={event.id} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Badge
                  theme={theme}
                  tone={
                    event.kind === "limit"
                      ? "warning"
                      : event.kind === "reset"
                        ? "success"
                        : event.kind === "switch" || event.kind === "fallback"
                          ? "strong"
                          : "muted"
                  }
                  label={ACTIVITY_LABEL[event.kind]}
                />
                <Text style={[text.small, { flex: 1 }]} numberOfLines={2}>
                  {detail}
                </Text>
                <Text style={[text.small, { color: theme.colors.foregroundMuted, fontVariant: NUMERALS }]}>
                  {formatAge(event.at, now)}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}
    </Card>
  );
}

/** A problem above the accounts; `onRetry` offers to ask the host again. */
function Notice({
  theme,
  tone = "warning",
  onRetry,
  children,
}: {
  theme: Theme;
  tone?: "warning" | "danger";
  onRetry?(): void;
  children: string;
}) {
  const text = useText(theme);
  return (
    <Card theme={theme}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <View style={{ flex: 1 }}>
          <Note theme={theme} icon="CircleAlert" color={text[tone].color}>
            <Text accessibilityRole="alert" style={text.small}>
              {children}
            </Text>
          </Note>
        </View>
        {onRetry ? <Button theme={theme} size="small" icon="RefreshCw" label="Retry" onPress={onRetry} /> : null}
      </View>
    </Card>
  );
}

function FamilySection({
  display,
  held,
  onHold,
  order,
  reorder,
  family,
  accounts,
  state,
  theme,
  compact,
  store,
  onAdd,
  onSignIn,
}: {
  display: Display;
  held: readonly string[];
  onHold: Dispatch<SetStateAction<readonly string[]>>;
  order?: string[];
  reorder?: (family: Family, ids: string[]) => void;
  family: Family;
  accounts: AccountView[];
  state: StateView;
  theme: Theme;
  compact: boolean;
  store: ZeroSubStore;
  onAdd(): void;
  onSignIn(account: AccountView, scope?: string): void;
}) {
  const text = useText(theme);
  const toast = useToast();
  const [collapsed, setCollapsed] = useState(false);
  const [section, setSection] = useState<"preview" | "setup" | null>(null);
  const [familyBusy, setFamilyBusy] = useState<string | null>(null);
  const preview = section === "preview";
  const showSetup = section === "setup";
  const [selected, setSelected] = useState("");
  const [headerFocused, setHeaderFocused] = useState(false);
  const [gridWidth, setGridWidth] = useState(0);
  const columns = compact ? 1 : Math.max(1, Math.floor((gridWidth + 12) / (328 + 12)));
  // A hair under the exact share, so rounding can't push a row's last card to the next line.
  const cardWidth = columns === 1 ? "100%" : (gridWidth + 12) / columns - 12.01;
  const now = Date.now();
  const health = poolHealth(accounts, now);
  const runFamilyAction = async (action: "clear_limits" | "enable_all" | "pause_non_default", doneLabel: string) => {
    setFamilyBusy(action);
    try {
      const { changed } = await store.rpc(familyAction, { family, action });
      toast.show(changed ? `${doneLabel} (${changed})` : "No accounts changed", { variant: "success" });
    } catch (err) {
      toast.error(describe(err));
    } finally {
      setFamilyBusy(null);
    }
  };
  const refreshFamily = async () => {
    setFamilyBusy("refresh");
    await store.refresh({ refreshUsage: true, family });
    setFamilyBusy(null);
  };
  const next = accounts.find(
    (a) =>
      a.id === state.nextAccount?.[family] && !isDisabled(a) && a.status !== "signed_out" && a.status !== "checking",
  );
  const stats = new Map(accounts.map((a) => [a, metrics(a, now)]));
  const read = (account: AccountView) => stats.get(account) ?? metrics(account, now);
  const matching =
    display.filter === "all"
      ? accounts
      : accounts.filter((a) => held.includes(a.id) || matchesFilter(a, display.filter));
  const visible = collapsed ? [] : sortedAccounts(matching, display.sort, read, order);
  const drag = useTileDrag(visible, theme.colors, (ids) => {
    // Replace only visible slots, including when CLI logins are hidden.
    const all = state.accounts.filter((a) => a.family === family);
    const moved = new Set(ids);
    let i = 0;
    reorder?.(
      family,
      sortedAccounts(all, display.sort, read, order).map(({ id }) => (moved.has(id) ? (ids[i++] ?? id) : id)),
    );
  });
  const draggable = !display.dense && reorder && visible.length > 1;
  const count =
    matching.length === accounts.length ? String(accounts.length) : `${matching.length} of ${accounts.length}`;
  const hasSetup = family === "pi" || (family === "claude" && (state.launchers || state.claudeHomes));
  const title = family === "codex" ? "ChatGPT (Codex)" : FAMILY_LABEL[family];
  const palette = quotaPalette(theme.colors.surface0);
  const accent =
    family === "claude" || family === "codex" || family === "antigravity"
      ? (palette?.[family] ?? theme.colors.foreground)
      : theme.colors.foreground;
  let weeklyLeft = 0;
  let measured = 0;
  let total = 0;
  let readings = 0;
  let banked = 0;
  let fable = 0;
  for (const account of accounts) {
    if (family === "pi" || account.auth === "api") continue;
    const reading = read(account);
    if (!account.usage || reading.stale || account.status === "signed_out" || account.status === "checking") continue;
    if (reading.weekly !== null) {
      weeklyLeft += reading.weekly;
      measured++;
    }
    banked += account.usage.resets?.available ?? 0;
    fable += account.usage.fableResets ?? 0;
    // Each account contributes its busiest weekly window once, including model-specific limits.
    let peak = -1;
    for (const limit of account.usage.windows) {
      if (limit.minutes === 10080 || /\bweekly\b/i.test(limit.label)) peak = Math.max(peak, limit.usedPercent);
    }
    if (peak >= 0) {
      total += Math.min(peak, 100);
      readings++;
    }
  }
  const resetSummary = banked ? resetBadge(banked, fable) : "";
  const weekly = readings ? formatPercent(total / readings) : null;
  const capacity = measured > 1 ? `${(weeklyLeft / 100).toFixed(2)} / ${measured} weekly quotas left` : null;
  const outlook = [next && selectionLabel(state, next), capacity].filter(Boolean).join(" · ");
  // Continues the line on desktops, and starts its own on phones.
  const wideOutlook = !compact && outlook ? ` · ${outlook.charAt(0).toLowerCase()}${outlook.slice(1)}` : "";
  const previewButton =
    !collapsed && family !== "pi" && (accounts.length > 1 || accounts.some((a) => a.excludedModels?.length)) ? (
      <Button
        size="small"
        theme={theme}
        icon={preview ? "X" : "Route"}
        label="Preview"
        accessibilityLabel={(preview ? "Close routing preview for " : "Preview routing for ") + title}
        expanded={preview}
        onPress={() => setSection(preview ? null : "preview")}
      />
    ) : null;
  return (
    <View style={{ gap: 12, marginTop: 12 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Pressable
          accessibilityRole={accounts.length ? "button" : "header"}
          accessibilityState={{ expanded: accounts.length ? !collapsed : undefined }}
          disabled={!accounts.length}
          aria-expanded={accounts.length ? !collapsed : undefined}
          accessibilityLabel={`${title}, ${count} account${accounts.length === 1 ? "" : "s"}${weekly === null ? "" : `, weekly${readings > 1 ? " average" : ""} ${weekly} used`}${resetSummary ? `, ${resetSummary}` : ""}`}
          onPress={() => {
            setCollapsed(!collapsed);
            setSection(null);
          }}
          onFocus={(event) => setHeaderFocused(focusVisible(event))}
          onBlur={() => setHeaderFocused(false)}
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: targetSize(32),
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            alignContent: "center",
            columnGap: 8,
            rowGap: 4,
            borderRadius: RADIUS.control,
            ...focusRing(headerFocused, theme.colors.accent),
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <ProviderIcon provider={family} size={19} color={accent} />
            <Text style={[text.heading, { color: accent }]}>
              {title}
              {accounts.length > 1 ? ` (${count})` : ""}
            </Text>
            {accounts.length ? (
              <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} color={theme.colors.foregroundMuted} size={15} />
            ) : null}
          </View>
          {weekly !== null ? (
            <Text
              style={[
                text.small,
                {
                  fontVariant: NUMERALS,
                  fontWeight: "600",
                  color: quotaColor(palette, total / readings, theme.colors.foreground),
                },
              ]}
            >
              Weekly{readings > 1 ? " average" : ""} · {weekly} used
            </Text>
          ) : null}
          {resetSummary ? <Text style={text.small}>{resetSummary}</Text> : null}
        </Pressable>
        {accounts.length > 0 && family !== "pi" ? (
          <IconButton
            theme={theme}
            icon="RefreshCw"
            label={`Refresh ${title} usage`}
            tooltip={`Refresh ${title}`}
            tooltipAlign="end"
            busy={familyBusy === "refresh"}
            onPress={() => void refreshFamily()}
          />
        ) : null}
        {hasSetup ? (
          <IconButton
            theme={theme}
            icon={showSetup ? "X" : "FolderOpen"}
            label={showSetup ? "Close provider setup" : "Provider setup"}
            expanded={showSetup}
            tooltip={showSetup ? undefined : "Folders and terminal settings"}
            tooltipAlign="end"
            onPress={() => {
              setCollapsed(false);
              setSection(showSetup ? null : "setup");
            }}
          />
        ) : null}
        {!compact ? previewButton : null}
        <Button
          theme={theme}
          icon="Plus"
          size="small"
          label="Add"
          accessibilityLabel={`Add ${FAMILY_LABEL[family]} account`}
          tooltip={
            family === "pi"
              ? "Add an API key, Vertex AI or a Pi folder"
              : family === "codex"
                ? "Sign in another ChatGPT account, or add an Azure key"
                : family === "claude"
                  ? "Add a subscription, API key, Bedrock or Vertex AI"
                  : `Sign in another ${FAMILY_LABEL[family]} account`
          }
          tooltipAlign="end"
          onPress={onAdd}
        />
      </View>
      {!collapsed && accounts.length >= 2 ? (
        <View style={{ gap: 6 }}>
          <View
            style={{
              height: 4,
              borderRadius: RADIUS.bar,
              overflow: "hidden",
              flexDirection: "row",
              gap: 2,
              backgroundColor: theme.colors.surface2,
            }}
          >
            {health.ready ? <View style={{ flex: health.ready, backgroundColor: theme.colors.statusSuccess }} /> : null}
            {health.limited ? (
              <View style={{ flex: health.limited, backgroundColor: theme.colors.statusWarning }} />
            ) : null}
            {health.signedOut ? (
              <View style={{ flex: health.signedOut, backgroundColor: theme.colors.statusDanger }} />
            ) : null}
            {health.disabled ? <View style={{ flex: health.disabled, backgroundColor: theme.colors.border }} /> : null}
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            <Text style={[text.small, { flex: 1, minWidth: 160 }]}>
              {[
                health.ready ? `${health.ready} ready` : "",
                health.limited ? `${health.limited} limited` : "",
                health.signedOut ? `${health.signedOut} signed out` : "",
                health.disabled ? `${health.disabled} paused` : "",
                !health.ready && health.earliestResetAt
                  ? `next reset ${formatResetIn(health.earliestResetAt, now)}`
                  : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
            {health.limited > 0 ? (
              <Button
                theme={theme}
                size="small"
                tone="secondary"
                label="Clear limits"
                busy={familyBusy === "clear_limits"}
                disabled={familyBusy !== null}
                onPress={() => void runFamilyAction("clear_limits", "Cleared limits")}
              />
            ) : null}
            {family !== "pi" && health.disabled > 0 ? (
              <Button
                theme={theme}
                size="small"
                tone="secondary"
                label="Enable all"
                busy={familyBusy === "enable_all"}
                disabled={familyBusy !== null}
                onPress={() => void runFamilyAction("enable_all", "Enabled accounts")}
              />
            ) : null}
            {family !== "pi" &&
            accounts.some((a) => a.isDefault) &&
            accounts.some((a) => !isDisabled(a) && !a.isDefault) ? (
              <Button
                theme={theme}
                size="small"
                tone="secondary"
                label="Pause backups"
                busy={familyBusy === "pause_non_default"}
                disabled={familyBusy !== null}
                onPress={() => void runFamilyAction("pause_non_default", "Paused non-default accounts")}
              />
            ) : null}
          </View>
        </View>
      ) : null}
      {previewButton ? (
        <>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={text.muted} numberOfLines={2}>
                {next ? (
                  <>
                    Next agent · <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{next.label}</Text>
                  </>
                ) : (
                  "No suggested account"
                )}
                {wideOutlook}
              </Text>
              {compact && outlook ? <Text style={text.small}>{outlook}</Text> : null}
            </View>
            {compact ? previewButton : null}
          </View>
          {preview ? <RoutePreview theme={theme} family={family} store={store} accounts={accounts} /> : null}
        </>
      ) : null}
      {hasSetup && showSetup ? (
        <Card theme={theme}>
          {family === "pi" ? <PiSectionNotes theme={theme} state={state} accounts={accounts} store={store} /> : null}
          {family === "claude" && state.launchers ? (
            <ShellHint
              theme={theme}
              directory={state.launchers}
              migration={state.launcherMigration ? { directory: state.launcherMigration, store } : undefined}
              accounts={accounts}
              example="claude-<account>.sh"
              note="Claude uses the account's settings and proxy over shell defaults."
            />
          ) : null}
          {family === "claude" && state.claudeHomes ? (
            <HomesHint theme={theme} family="claude" homes={state.claudeHomes} store={store} />
          ) : null}
        </Card>
      ) : null}
      {!collapsed && accounts.length > 0 ? (
        <View
          onLayout={display.dense || compact ? undefined : (event) => setGridWidth(event.nativeEvent.layout.width)}
          style={display.dense ? { gap: 4 } : { flexDirection: "row", flexWrap: "wrap", gap: 12 }}
        >
          {display.dense ? <TableHeader compact={compact} theme={theme} /> : null}
          {visible.map((account, index) => (
            <Animated.View
              key={account.id}
              ref={draggable ? drag.ref(account.id) : undefined}
              collapsable={!draggable}
              style={
                display.dense
                  ? selected === account.id
                    ? { gap: 4 }
                    : undefined
                  : { width: cardWidth, minHeight: columns > 1 ? 224 : undefined, ...drag.style(account.id) }
              }
            >
              {display.dense ? (
                <AccountRow
                  theme={theme}
                  account={account}
                  compact={compact}
                  next={account === next}
                  stats={read(account)}
                  open={selected === account.id}
                  toggle={() => setSelected(selected === account.id ? "" : account.id)}
                />
              ) : null}
              {!display.dense || selected === account.id ? (
                <AccountCard
                  grip={draggable ? drag.grip(account, index) : null}
                  stats={read(account)}
                  dense={display.dense}
                  compact={compact}
                  account={account}
                  theme={theme}
                  store={store}
                  paidFallback={state.paidApiFallback ?? false}
                  isolatedBrowserProfiles={state.isolatedBrowserProfiles === true}
                  onHold={onHold}
                  onSignIn={(scope) => onSignIn(account, scope)}
                />
              ) : null}
            </Animated.View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

type BusyKey = "default" | "remove" | "clear" | "toggle" | "usage" | "next" | "sessions" | "priority" | "browser";

/** Card header icon button. */
interface CardAction {
  icon: string;
  label: string;
  tooltip?: string;
  tone?: "danger";
  busy?: boolean;
  expanded?: boolean;
  pressed?: boolean;
  onPress(): void;
}

const levels = Array.from({ length: 9 }, (_, i) => ({ label: String(i + 1), value: String(i + 1) }));
const priorities = [{ label: "Unranked", value: "none" }, ...levels];
const weights = levels.map(({ value }) => ({ label: `${value}×`, value }));

function AccountCard({
  grip,
  stats,
  dense,
  compact,
  account,
  theme,
  store,
  paidFallback,
  isolatedBrowserProfiles,
  onHold,
  onSignIn,
}: {
  account: AccountView;
  theme: Theme;
  store: ZeroSubStore;
  grip?: ReactNode;
  stats: ReturnType<typeof metrics>;
  dense: boolean;
  /** Paid API accounts may take over automatically once all subscriptions are exhausted. */
  paidFallback: boolean;
  /** Experimental isolated browser profiles setting is enabled. */
  isolatedBrowserProfiles?: boolean;
  compact: boolean;
  /** Adds the account while a form or question of its card is open. */
  onHold: Dispatch<SetStateAction<readonly string[]>>;
  onSignIn(scope?: string): void;
}) {
  const text = useText(theme);
  const toast = useToast();
  const shown = useShown();
  // Actions overlap (a usage read during a removal, say), so each keeps its own flag.
  const [busy, setBusy] = useState<Partial<Record<BusyKey, boolean>>>({});
  const [dialog, setDialog] = useState<
    "rename" | "api" | "azure" | "bedrock" | "proxy" | "fast" | "sessions" | "reset" | "resetBrowser"
  >();
  const closeDialog = () => setDialog(undefined);
  const scheduledFast = account.codexFastUntil;
  const fastUntil =
    scheduledFast && codexFastLive(scheduledFast, account.codexFastZone, Date.now()) ? scheduledFast : undefined;
  const api = account.auth === "api";
  // Azure OpenAI (endpoint, key, prices) and AWS Bedrock (region, credentials, models, prices) have their own forms.
  const azure = account.azure !== null;
  const bedrock = account.bedrock !== null;
  // Open Remove dialog; a string is why the server refused, shown there until it reopens.
  const [confirmRemove, setConfirmRemove] = useState<boolean | string>(false);
  const [heldChats, setHeldChats] = useState<Array<{ agentId: string; title: string | null }> | null>(null);
  const removeOpen = useRef(false);
  removeOpen.current = confirmRemove !== false;
  const closeRemove = () => {
    removeOpen.current = false;
    setConfirmRemove(false);
    setHeldChats(null);
  };
  const [routing, setRouting] = useState(dense);
  const [expanded, setExpanded] = useState(false);
  const links = expanded ? (account.portals ?? []) : [];
  const details = !expanded
    ? null
    : bedrock
      ? joinDetails([bedrockCardDetails(account), cardDetails(account)])
      : (piCardDetails(account) ?? cardDetails(account) ?? azureCardDetails(account) ?? openAiCardDetails(account));
  // The buttons past the first few, shown under the name (see `splitCardActions`).
  const [moreActions, setMoreActions] = useState(false);
  // Reset to off whenever the Remove dialog opens for an account with a retained folder.
  const [signOut, setSignOut] = useState(false);
  const [planDraft, setPlanDraft] = useState<PlanDraft>();
  const savedModels = account.excludedModels?.join(", ") ?? "";
  const [modelDraft, setModelDraft] = useState<{ saved: string; value: string }>();
  // Dropped once the saved list changes: back at its old value later, the list would show the old edit.
  if (modelDraft && modelDraft.saved !== savedModels) setModelDraft(undefined);
  const draft = modelDraft?.saved === savedModels ? modelDraft.value : savedModels;
  const modelsEdited = routing && draft !== savedModels;
  const asking = Boolean((planDraft && expanded) || modelsEdited || dialog || confirmRemove !== false);
  useEffect(() => {
    if (!asking) return;
    onHold((all) => [...all, account.id]);
    return () => onHold((all) => all.filter((id) => id !== account.id));
  }, [asking, account.id, onHold]);
  const resets = account.usage?.resets ?? null;
  const fableResets = account.usage?.fableResets;
  const credits = account.usage?.credits ?? null;
  const extraUsage = account.usage?.extraUsage ? formatExtraUsage(account.usage.extraUsage) : null;
  const vertex = account.vertex;
  const plan = azure || bedrock || vertex ? null : formatPlan(account.plan);
  const subtitle = vertex ? `${vertex.project}\u00a0· ${vertex.region}` : accountSubtitle(account);
  const signedOut = account.status === "signed_out";
  // Signed-out status can mask a disabled account.
  const disabled = isDisabled(account);

  const windows = account.usage?.windows ?? [];
  async function run(key: BusyKey, work: () => Promise<void>, onError?: (error: unknown) => void) {
    setBusy((all) => ({ ...all, [key]: true }));
    try {
      await work();
    } catch (error) {
      if (onError) onError(error);
      else toast.error(describe(error));
    } finally {
      setBusy((all) => ({ ...all, [key]: false }));
    }
  }
  const saveCeiling = useCallback(
    async (windowId: string, percent: number) => {
      try {
        await store.rpc(setQuotaCeiling, { accountId: account.id, windowId, percent });
        await store.refresh();
      } catch (error) {
        toast.error(describe(error));
      }
    },
    [account.id, store, toast],
  );
  const agents =
    account.agentCount === 0 ? "Idle" : `${account.agentCount} agent${account.agentCount === 1 ? "" : "s"}`;
  const freshness =
    account.status !== "checking" && !signedOut && !disabled && !stats.stale && account.usage && windows.length > 0
      ? `updated\u00a0${formatAge(account.usage.fetchedAt)}`
      : null;

  // Sets the account aside for a while, or brings it back; its agents move off it and back.
  async function toggle() {
    const enabling = isDisabled(account);
    await run(
      "toggle",
      async () => {
        const result = await store.rpc(setAccountEnabled, { accountId: account.id, enabled: enabling });
        const message = describeReopen(`${account.label} is ${enabling ? "enabled" : "disabled"}`, result);
        const stayed =
          result.stayed > 0
            ? ` · ${result.stayed} ${FAMILY_LABEL[account.family]} conversation${result.stayed === 1 ? " stays" : "s stay"} on it (they can't change accounts)`
            : "";
        toast.show(`${message}${stayed}`, {
          variant: result.failed.length > 0 ? "warning" : "success",
          durationMs: 5_000,
        });
      },
      movingError,
    );
  }

  async function makeDefault() {
    await run(
      "default",
      async () => {
        const summary = await store.rpc(setDefaultAccount, { accountId: account.id });
        toast.show(describeReopen(`${account.label} is now the default`, summary), {
          variant: summary.failed.length > 0 ? "warning" : "success",
        });
        await store.refresh();
      },
      movingError,
    );
  }

  function movingError(error: unknown) {
    if (stoppedWaiting(error)) toast.show(stillMoving(account.label), { variant: "info", durationMs: 5_000 });
    else toast.error(describe(error));
  }

  const models = modelsEdited
    ? ExcludedModelsSchema.safeParse(
        draft
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean),
      )
    : null;
  async function changePriority(
    patch: { priority: number | null } | { weight: number } | { excludedModels: string[] },
  ) {
    await run("priority", async () => {
      await store.rpc(setAccountPriority, { accountId: account.id, ...patch });
      await store.refresh();
      if ("excludedModels" in patch) setModelDraft(undefined);
      toast.show(
        "priority" in patch
          ? patch.priority === null
            ? `${account.label} is now unranked`
            : `${account.label} is now priority ${patch.priority}`
          : "weight" in patch
            ? `${account.label} weight is now ${patch.weight}×`
            : `${account.label} model exclusions saved`,
        { variant: "success" },
      );
    });
  }

  async function nextAgent() {
    const enabled = !account.nextAgentUntil;
    await run("next", async () => {
      await store.rpc(setNextAgentAccount, { accountId: account.id, enabled });
      toast.show(
        enabled ? `Next agent uses ${account.label} if available. Expires in 10 minutes.` : "Next-agent pick canceled",
        { variant: "success" },
      );
      await store.refresh();
    });
  }

  // Check Claude Code's route to Anthropic via the account proxy if set.
  // Show the reading or failure reason on the card.
  async function refreshUsage() {
    await run("usage", () => store.refresh({ refreshUsage: true, accountId: account.id }));
  }

  // Shares the account's sessions folder with the CLI's own, or gives it its own again.
  async function shareSessions() {
    const share = !account.sessionsShared;
    await run("sessions", async () => {
      await store.rpc(setAccountSessionsShared, { accountId: account.id, shared: share });
      toast.show(
        share
          ? `${account.label} now uses the default sessions folder`
          : `${account.label} now uses its own sessions folder`,
        { variant: "success" },
      );
      await store.refresh();
    });
    closeDialog();
  }

  function openProfile() {
    void run("browser", () =>
      store.rpc(openBrowserProfile, { accountId: account.id }).then((info) => {
        toast.show(
          info.exists
            ? `Isolated browser profile: ${info.profileDir}`
            : "Browser profile missing on disk. Sign in again.",
          { variant: info.exists ? "info" : "warning" },
        );
      }),
    );
  }

  function resetProfile() {
    void run("browser", () =>
      store.rpc(resetBrowserProfile, { accountId: account.id }).then(() => {
        toast.show(`Cleared browser profile for ${account.label}`, { variant: "success" });
        closeDialog();
      }),
    );
  }

  // When the user knows better, for example after upgrading the plan or buying credits.
  async function markAvailable() {
    await run("clear", async () => {
      await store.rpc(clearAccountLimit, { accountId: account.id });
      toast.show(`${account.label} is available again`, { variant: "success" });
    });
  }

  async function remove(archive?: string[]) {
    await run(
      "remove",
      async () => {
        const signingOut = signOut && offersSignOut(account);
        const result = await store.rpc(removeAccount, {
          accountId: account.id,
          ...(signingOut ? { signOut: true } : {}),
          ...(archive ? { archive } : {}),
        });
        const removed = !account.externalHome
          ? `Removed ${account.label}`
          : signingOut
            ? `Removed ${account.label}; signed out once no agent runs on it, files kept`
            : `Removed ${account.label}; sign-in and files kept`;
        const archived = result.archived
          ? `${removed} (${result.archived} conversation${result.archived === 1 ? "" : "s"} archived)`
          : removed;
        toast.show(describeReopen(archived, result.moves), {
          variant: result.moves.failed.length ? "warning" : "success",
        });
        closeRemove();
        void store.refresh();
      },
      async (error) => {
        if (stoppedWaiting(error)) {
          toast.show(
            archive
              ? `Still archiving conversations on ${account.label} and removing it. Reopen Remove to see what's left.`
              : `Still removing ${account.label}; agents move off it. Timelines say when switched.`,
            { variant: "info", durationMs: 5_000 },
          );
          void store.refresh();
          closeRemove();
        } else if (shown.current) {
          removeOpen.current = true;
          setConfirmRemove(describe(error) || true);
          const chats = !conversationsMove(account.family)
            ? await store.rpc(heldConversations, { accountId: account.id }).then(
                (r) => r.conversations ?? null,
                () => null,
              )
            : null;
          if (shown.current && removeOpen.current) setHeldChats(chats);
        } else toast.error(describe(error));
      },
    );
  }

  function act(
    icon: string,
    label: string,
    tooltip: string | undefined,
    onPress: CardAction["onPress"],
    extra?: Partial<CardAction>,
  ): CardAction {
    return { icon, label, tooltip, onPress, ...extra };
  }
  function openSite(url?: string) {
    void run("browser", async () => {
      const result = await store.rpc(openAccountBrowser, { accountId: account.id, ...(url ? { url } : {}) });
      if (!result.opened) toast.error("Isolated browser unavailable on this host.");
    });
  }
  function offered(key: CardActionKey): CardAction {
    switch (key) {
      case "clear":
        return act(
          "CircleCheck",
          "Mark as available again",
          "Use before its limit resets if it has room",
          markAvailable,
          { busy: busy.clear },
        );
      case "next":
        return act(
          account.nextAgentUntil ? "CircleX" : "SquarePlus",
          account.nextAgentUntil ? "Cancel next pick" : "Use for next agent",
          account.nextAgentUntil ? "Cancel this one-time account choice" : "For the next new agent, within 10 minutes",
          nextAgent,
          { busy: busy.next, pressed: Boolean(account.nextAgentUntil) },
        );
      case "default":
        return act("Star", "Make default", "Set the default account for this provider", makeDefault, {
          busy: busy.default,
        });
      case "priority":
        return act(
          "ListOrdered",
          "Priority and weight",
          "Set priority, weight and model exclusions",
          () => setRouting(!routing),
          { expanded: routing },
        );
      case "toggle":
        return act(
          disabled ? "CirclePlay" : "CirclePause",
          disabled ? "Enable account" : "Disable for now",
          disabled ? "Enable: agents can use this account again" : "Disable: agents stop using it, move to others",
          toggle,
          { busy: busy.toggle },
        );
      case "fast":
        return act(
          "Gauge",
          `Fast mode${fastUntil ? ` until ${formatDay(fastUntil)}` : ""}`,
          fastUntil
            ? `On through the end of ${formatDay(fastUntil)}`
            : "Set when temporary Fast mode ends for this account",
          () => setDialog("fast"),
          { pressed: Boolean(fastUntil) },
        );
      case "usage":
        return act(
          "RefreshCw",
          "Refresh usage",
          account.proxy ? `Refresh usage now, through ${account.proxy}` : "Refresh this account's usage now",
          refreshUsage,
          { busy: busy.usage },
        );
      case "api":
        if (vertex)
          return act("KeyRound", "Vertex AI settings", "Change the service account, project or location", () =>
            setDialog("api"),
          );
        return act(
          "KeyRound",
          "API settings",
          `Change its key${account.family === "codex" ? "" : account.family === "claude" ? ", base URL and traffic switches" : " and base URL"}`,
          () => setDialog("api"),
        );
      case "azure":
        return act("KeyRound", "Azure settings", "Azure settings: endpoint, key and prices", () => setDialog("azure"));
      case "bedrock":
        return act("KeyRound", "Bedrock settings", "Bedrock: region, credentials, models, prices", () =>
          setDialog("bedrock"),
        );
      case "proxy":
        return act("Globe", "Proxy", "Proxy: the network this account uses", () => setDialog("proxy"));
      case "sessions":
        return act(
          account.sessionsShared ? "Unlink" : "Link",
          account.sessionsShared ? "Own sessions folder" : "Default sessions folder",
          account.sessionsShared
            ? "Stop sharing its sessions. Asks first."
            : "Share its sessions with the CLI. Asks first.",
          () => setDialog("sessions"),
          { busy: busy.sessions },
        );
      case "launchBrowser":
        return act(
          "ExternalLink",
          "Open Browser",
          "Open this account's isolated browser on the host",
          () => openSite(),
          { busy: busy.browser },
        );
      case "openBrowser":
        return act(
          "ExternalLink",
          "Open browser profile",
          "Open this account's isolated browser profile",
          openProfile,
          { busy: busy.browser },
        );
      case "resetBrowser":
        return act(
          "RotateCcw",
          "Reset browser profile",
          "Clear this account's isolated browser profile",
          () => setDialog("resetBrowser"),
          { tone: "danger", busy: busy.browser },
        );
      case "login":
        return act("LogIn", "Sign in again", `Renew your sign-in for ${account.label}`, () => onSignIn());
      case "rename":
        return act("Pencil", "Rename", undefined, () => setDialog("rename"));
      case "remove":
        return act(
          "Trash2",
          "Remove",
          removeText(account).tooltip,
          () => {
            setSignOut(false);
            setHeldChats(null);
            setConfirmRemove(true);
          },
          { tone: "danger", busy: busy.remove },
        );
    }
  }
  const keys = cardActions(account, isolatedBrowserProfiles).filter(
    (key) => !sideBySide || !["next", "default", "toggle", "sessions", "remove"].includes(key),
  );
  const split = splitCardActions(keys, compact ? (targetSize(30) > 30 ? 1 : 2) : 3);
  const iconButton = (key: CardActionKey | "more", action: CardAction) => (
    <IconButton
      key={key}
      theme={theme}
      icon={action.icon}
      label={`${action.label} for ${account.label}`}
      tooltip={action.tooltip}
      tooltipAlign="end"
      tone={action.tone}
      busy={action.busy}
      expanded={action.expanded}
      pressed={action.pressed}
      onPress={action.onPress}
    />
  );
  const actionRow = (
    <View style={{ ...iconEdge(), flexDirection: "row", alignItems: "center", gap: 2 }}>
      {split.inline.map((key) => iconButton(key, offered(key)))}
      {split.more.length > 0
        ? iconButton("more", {
            icon: "Ellipsis",
            label: moreActions ? "Fewer actions" : "More actions",
            expanded: moreActions,
            tooltip: moreActions ? "Fewer actions" : "More actions",
            onPress: () => setMoreActions((open) => !open),
          })
        : null}
    </View>
  );
  // Under the name and the card's full width, so the name stays readable; it starts at the card's left.
  const moreRow =
    moreActions && split.more.length > 0 ? (
      <View style={{ paddingVertical: 4, borderTopWidth: 1, borderBottomWidth: 1, borderColor: theme.colors.border }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", marginHorizontal: -6 }}>
          {split.more.map((key, index) => {
            const action = offered(key);
            return (
              <Button
                key={key}
                theme={theme}
                size="menu"
                {...action}
                accessibilityLabel={`${action.label} for ${account.label}`}
                tooltipAlign={index % 2 ? "end" : "start"}
                onPress={() => {
                  setMoreActions(false);
                  action.onPress();
                }}
              />
            );
          })}
        </View>
      </View>
    ) : null;
  const badge = (label: string, tone?: ComponentProps<typeof Badge>["tone"], icon?: string) => (
    <Badge key={label} theme={theme} label={label} tone={tone} icon={icon} />
  );
  const rank = [account.priority && `Priority ${account.priority}`, account.weight && `Weight ${account.weight}×`]
    .filter(Boolean)
    .join(" · ");
  const badges = [
    disabled && badge("Disabled", "inverse"),
    account.isDefault && badge("Default", disabled ? "muted" : "strong", "Star"),
    rank && badge(rank),
    plan && badge(plan),
    (api || azure || bedrock) &&
      badge(azure ? "Azure · API" : bedrock ? "Bedrock · API" : vertex ? "Vertex AI" : "API"),
    expanded && account.kind === "main" && badge("CLI login"),
    account.status === "checking" && badge("Checking"),
    account.status === "limited" &&
      badge(account.ceilingHit ? "Quota maximum reached" : "Limit reached", "danger", "CircleAlert"),
    signedOut && badge("Signed out", "warning", "LogOut"),
    account.pace?.gated && badge("Held back", "warning", "Hourglass"),
    fastUntil && badge(`Fast until ${formatDay(fastUntil)}`, "success", "Gauge"),
    !signedOut && resets && badge(resetBadge(resets.available, fableResets, resets.expiresAt), "success", "TimerReset"),
    !signedOut && expanded && fableResets === 0 && badge("0 Fable resets"),
    isolatedBrowserProfiles && account.browserProfile?.enabled && badge("Browser profile", undefined, "Globe"),
  ].filter(Boolean);
  const removeCopy = confirmRemove ? removeText(account, signOut) : null;

  return (
    <Card theme={theme} fill muted={disabled}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 38 }}>
        {grip}
        <Avatar theme={theme} label={account.label} status={disabled ? "disabled" : account.status} />
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text style={text.strong} numberOfLines={expanded ? undefined : 1}>
            {account.label}
          </Text>
          {subtitle ? (
            <Text style={text.small} numberOfLines={expanded ? undefined : 1}>
              {subtitle}
            </Text>
          ) : null}
        </View>
        {actionRow}
      </View>
      {moreRow}

      {badges.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>{badges}</View>
      ) : null}

      {details ? (
        <Text selectable accessibilityLiveRegion="polite" style={text.small}>
          {details}
        </Text>
      ) : null}
      {account.moving ? (
        <Text
          accessibilityLiveRegion={account.moving.error ? "assertive" : "polite"}
          accessibilityRole={account.moving.error ? "alert" : undefined}
          style={account.moving.error ? [text.small, { color: text.danger.color }] : text.small}
        >
          {sentence(
            account.moving.error
              ? `Couldn't move its folder to ${account.moving.to}: ${account.moving.error}`
              : account.moving.stays
                ? `Its folder stays where it is instead of moving to ${account.moving.to}: ${account.moving.stays}`
                : `Moving its folder to ${account.moving.to}${account.moving.waiting ? `: ${account.moving.waiting}` : "…"}`,
          )}
        </Text>
      ) : null}

      <View style={{ gap: 8 }}>
        {signedOut ? (
          <Text style={text.small}>
            {vertex
              ? "Check the service account and project in Vertex AI settings."
              : bedrock
                ? `${sentence(account.apiError ?? "AWS refused the credentials.")} Fix its credentials, region or models to use this account.`
                : azure && account.apiError
                  ? `${sentence(account.apiError)} Enter a working key to use this account.`
                  : api
                    ? "The key was refused. Enter a working one to use this account."
                    : (account.apiError ?? "Sign in again to use this account.")}
          </Text>
        ) : azure || bedrock ? (
          <ApiUsage theme={theme} account={account} paidFallback={paidFallback} expanded={expanded} />
        ) : vertex ? (
          <Text style={text.small}>
            {billingLine("use", account, paidFallback, expanded)}
            {vertex.openCode ? " · OpenCode" : ""}
            {vertex.model ? ` · ${vertex.model}` : account.family === "pi" ? " · select google-vertex in Pi" : ""}
          </Text>
        ) : api ? (
          <Text style={text.small}>
            {[
              billingLine("use", account, paidFallback, expanded),
              expanded &&
                (account.api?.disableNonessentialTraffic
                  ? "nonessential traffic off"
                  : [
                      account.api?.disableTelemetry && "telemetry off",
                      account.api?.disableErrorReporting && "error reporting off",
                    ]
                      .filter(Boolean)
                      .join(", ")),
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        ) : windows.length > 0 ? (
          windows.map((limit) => (
            <UsageBar
              muted={disabled}
              key={limit.id}
              theme={theme}
              label={limit.label}
              usedPercent={limit.usedPercent}
              elapsed={windowElapsed(limit)}
              reset={formatResetIn(limit.resetsAt)}
              ceiling={account.quotaCeilings?.[limit.id] ?? 100}
              windowId={limit.id}
              onCeiling={saveCeiling}
            />
          ))
        ) : disabled ? null : (
          <Text style={text.small}>
            {[limitSummary(account), account.usage?.error].filter(Boolean).join(" · ") ||
              (account.usage ? "No usage limits reported." : "Checking usage…")}
          </Text>
        )}
        {stats.stale && !signedOut && !disabled && windows.length > 0 && !account.usage?.error ? (
          <AlertText theme={theme} tone="warning" small>
            Usage may be out of date. Refresh to check.
          </AlertText>
        ) : null}
        {stats.forecast || stats.waste ? <Text style={text.small}>{stats.forecast ?? stats.waste}</Text> : null}
        {!signedOut && account.usage?.agyCredits != null ? (
          <Text style={text.small}>
            {creditsLeft(account.usage.agyCredits, "AI")}
            {account.usage.agyCreditsCached ? " (last known)" : ""}
          </Text>
        ) : null}
        {!signedOut && credits ? <Text style={text.small}>{formatCredits(credits)}</Text> : null}
        {!signedOut && extraUsage ? <Text style={text.small}>{extraUsage}</Text> : null}
        {!signedOut && !disabled && windows.length > 0 && account.usage?.error ? (
          <AlertText theme={theme} tone="warning" small>
            Last known usage · {account.usage.error}
          </AlertText>
        ) : null}
        {!signedOut && expanded && fableResets && !resets?.blockedReason ? (
          <Text style={text.small}>Use Fable resets in Claude under Settings&nbsp;→&nbsp;Usage.</Text>
        ) : !signedOut && fableResets === undefined && account.usage?.checkResetsInClaude && !resets?.blockedReason ? (
          <Text style={text.small}>Check for banked Fable resets in Claude under Settings&nbsp;→&nbsp;Usage.</Text>
        ) : null}
        {!signedOut && resets?.blockedReason ? <Text style={text.small}>{resets.blockedReason}</Text> : null}
        {routing && account.family !== "pi" ? (
          <SettingsCard>
            {usesApiKey(account) ? null : (
              <SettingsSelect
                label="Priority"
                hint="1 first, unranked last."
                value={String(account.priority ?? "none")}
                options={priorities}
                disabled={busy.priority}
                onValueChange={(value) => changePriority({ priority: value === "none" ? null : Number(value) })}
              />
            )}
            {usesApiKey(account) ? null : (
              <SettingsSelect
                label="Weight"
                hint="Share in weighted rotation."
                value={String(account.weight ?? 1)}
                options={weights}
                disabled={busy.priority}
                onValueChange={(value) => changePriority({ weight: Number(value) })}
              />
            )}
            <SettingsInput
              key={savedModels}
              label="Skip models"
              placeholder="None"
              hint="Automatic routing only. Comma-separated model&nbsp;IDs or words."
              initialValue={draft}
              onChangeText={(value) => setModelDraft({ saved: savedModels, value })}
              error={models?.success === false ? "Up to 32 model IDs, no spaces or wildcards." : null}
              disabled={busy.priority}
            />
            {modelsEdited ? (
              <SettingsAction
                label="Save skipped models"
                actionLabel="Save"
                disabled={busy.priority || !models?.success}
                onPress={() => {
                  if (models?.success) void changePriority({ excludedModels: models.data });
                }}
              />
            ) : null}
          </SettingsCard>
        ) : null}
        {links.length ? (
          <View style={{ gap: 8, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 10 }}>
            <Text style={text.body}>Billing and spending</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {links.map(([label, url]) => (
                <Button
                  key={url}
                  theme={theme}
                  size="small"
                  label={label}
                  icon="ExternalLink"
                  disabled={busy.browser}
                  onPress={() => openSite(url)}
                />
              ))}
            </View>
            <Text style={text.small}>Verify the account and organization before confirming changes.</Text>
          </View>
        ) : null}
        {expanded || planDraft || account.planSettings || account.billing ? (
          <AccountPlan
            theme={theme}
            store={store}
            account={account}
            expanded={expanded}
            values={planDraft}
            setValues={setPlanDraft}
          />
        ) : null}
        {expanded && account.pace ? (
          <View style={{ borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 10 }}>
            <PaceSection theme={theme} pace={account.pace} />
          </View>
        ) : null}
        {!signedOut && account.scopeHomes?.length ? (
          <View style={{ gap: 6, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 10 }}>
            {account.scopeHomes.map((scope) => (
              <View
                key={scope.folder}
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <Text selectable style={[text.small, { flexShrink: 1 }]} numberOfLines={2}>
                  {scope.folder} ·{" "}
                  {scope.signedIn ? "signed in" : "not signed in: its provider's agents don't use this account"}
                </Text>
                {scope.signedIn ? null : (
                  <Button
                    theme={theme}
                    size="small"
                    label="Sign in for this folder"
                    icon="LogIn"
                    accessibilityLabel={`Sign in for ${scope.folder}`}
                    tooltip={`Sign ${account.label} in for agents that use ${scope.folder}`}
                    onPress={() => onSignIn(scope.folder)}
                  />
                )}
              </View>
            ))}
          </View>
        ) : null}
      </View>

      <View
        style={{
          marginTop: "auto",
          paddingTop: 8,
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          columnGap: 6,
          rowGap: 8,
        }}
      >
        <Icon name="Bot" size={14} color={theme.colors.foregroundMuted} />
        <Text style={[text.small, { flex: 1 }]} numberOfLines={2}>
          {freshness ? `${agents} · ${freshness}` : agents}
        </Text>
        {signedOut ? (
          <View style={ROW}>
            {disabled ? (
              <Button
                theme={theme}
                size="small"
                icon="CirclePlay"
                label="Enable"
                busy={busy.toggle}
                onPress={() => void toggle()}
              />
            ) : null}
            <Button
              theme={theme}
              size="small"
              tone="primary"
              icon={api ? "KeyRound" : "LogIn"}
              label={bedrock || vertex ? "Fix settings" : api ? "Fix key" : "Sign in"}
              tooltip={
                vertex
                  ? "Check Vertex AI settings"
                  : bedrock
                    ? "Fix this account's AWS credentials, region or models"
                    : api
                      ? "Enter a working key for this account"
                      : "Sign this account in again"
              }
              tooltipAlign="end"
              onPress={
                api || azure || bedrock
                  ? () => setDialog(azure ? "azure" : bedrock ? "bedrock" : "api")
                  : () => onSignIn()
              }
            />
          </View>
        ) : disabled ? (
          <Button
            theme={theme}
            size="small"
            tone="primary"
            icon="CirclePlay"
            label="Enable"
            tooltip="Use this account again; its agents move back to it"
            tooltipAlign="end"
            busy={busy.toggle}
            onPress={() => void toggle()}
          />
        ) : resets && !account.ceilingHit ? (
          <Button
            theme={theme}
            size="small"
            tone={account.status === "limited" ? "primary" : "secondary"}
            icon="TimerReset"
            label="Use reset"
            accessibilityLabel={`Use a banked reset for ${account.label}`}
            tooltip={
              resets.usableNow
                ? "Refill its limits with a banked reset"
                : (resets.blockedReason ?? "This reset can't be used yet")
            }
            tooltipAlign="end"
            disabled={!resets.usableNow}
            onPress={() => setDialog("reset")}
          />
        ) : null}
        <View style={iconEdge()}>
          <IconButton
            theme={theme}
            icon={expanded ? "ChevronUp" : "ChevronDown"}
            label={expanded ? `Hide details for ${account.label}` : `Show details for ${account.label}`}
            expanded={expanded}
            tooltip="Details and billing"
            tooltipAlign="end"
            onPress={() => {
              setRouting(!expanded);
              setExpanded(!expanded);
            }}
          />
        </View>
      </View>
      {dialog === "reset" ? (
        <Modal title="Use a banked reset?" open onOpenChange={closeDialog}>
          <Modal.Content>
            <ResetConfirm
              theme={theme}
              store={store}
              account={account}
              onCancel={closeDialog}
              onFinished={(result) => {
                closeDialog();
                const { message, variant } = redeemToast(account.label, result);
                if (variant === "error") toast.error(message);
                else toast.show(message, { variant, durationMs: 5_000 });
              }}
            />
          </Modal.Content>
        </Modal>
      ) : null}

      {dialog === "rename" ? <RenameModal theme={theme} account={account} store={store} onClose={closeDialog} /> : null}
      {dialog === "api" ? (
        vertex && (account.family === "claude" || account.family === "antigravity" || account.family === "pi") ? (
          <Modal open title={`Vertex AI settings for ${account.label}`} onOpenChange={closeDialog}>
            <Modal.Content>
              <VertexAccountForm
                theme={theme}
                account={account}
                family={account.family}
                store={store}
                onDone={closeDialog}
                onCancel={closeDialog}
              />
            </Modal.Content>
          </Modal>
        ) : (
          <ApiAccountModal theme={theme} store={store} account={account} onClose={closeDialog} />
        )
      ) : null}
      {dialog === "azure" ? (
        <AzureAccountModal
          theme={theme}
          store={store}
          account={account}
          paidFallback={paidFallback}
          onClose={closeDialog}
        />
      ) : null}
      {dialog === "bedrock" ? (
        <BedrockAccountModal
          theme={theme}
          store={store}
          account={account}
          paidFallback={paidFallback}
          onClose={closeDialog}
        />
      ) : null}
      {dialog === "proxy" ? <ProxyModal theme={theme} store={store} account={account} onClose={closeDialog} /> : null}
      {dialog === "fast" ? (
        <CodexFastModal theme={theme} store={store} account={account} onClose={closeDialog} />
      ) : null}
      {dialog === "sessions" ? (
        <Modal
          title={account.sessionsShared ? "Use its own sessions folder?" : "Use the default sessions folder?"}
          open
          onOpenChange={closeDialog}
        >
          <Modal.Content>
            <Text style={text.body}>
              {account.sessionsShared
                ? `${account.label} gets an empty sessions folder of its own, and its sessions and the ones in ~/.claude/sessions stop seeing each other. What it registered in ~/.claude/sessions stays there.`
                : `${account.label}'s sessions folder becomes Claude Code's default, ~/.claude/sessions, so its sessions, the CLI's and others using that folder share them. What its own folder holds is copied there first, without overwriting anything, and the folder is kept beside it as sessions.bak-<time>.`}
            </Text>
            {formActions(theme, {
              onCancel: closeDialog,
              saving: busy.sessions,
              icon: account.sessionsShared ? "Unlink" : "Link",
              label: account.sessionsShared ? "Use its own folder" : "Use the default folder",
              tooltip: account.sessionsShared
                ? "Give this account an empty sessions folder of its own"
                : "Switch this account to ~/.claude/sessions",
              onPress: () => void shareSessions(),
            })}
          </Modal.Content>
        </Modal>
      ) : null}
      {dialog === "resetBrowser" ? (
        <Modal title={`Reset browser profile for ${account.label}?`} open onOpenChange={closeDialog}>
          <Modal.Content>
            <Text style={text.body}>
              Clears the isolated browser profile and cookies for {account.label}. Your CLI login stays signed in.
            </Text>
            {formActions(theme, {
              onCancel: closeDialog,
              saving: busy.browser,
              tone: "danger",
              icon: "RotateCcw",
              label: "Reset profile",
              onPress: resetProfile,
            })}
          </Modal.Content>
        </Modal>
      ) : null}
      {removeCopy ? (
        <Modal
          title={`Remove ${account.label}?`}
          open
          onOpenChange={(open) => {
            if (!open) closeRemove();
          }}
        >
          <Modal.Content>
            <Text style={text.body}>{removeCopy.body}</Text>
            {offersSignOut(account) ? (
              <SettingsCard>
                <SettingsSwitch
                  label="Also sign it out"
                  hint="On this machine, once no agent runs on it."
                  value={signOut}
                  disabled={busy.remove}
                  onValueChange={setSignOut}
                />
              </SettingsCard>
            ) : null}
            {confirmRemove !== true ? (
              <AlertText theme={theme} selectable>
                {confirmRemove}
              </AlertText>
            ) : null}
            {formActions(theme, {
              onCancel: closeRemove,
              saving: busy.remove,
              tone: "danger",
              ...(heldChats?.length
                ? {
                    icon: "Archive",
                    label:
                      heldChats.length === 1 ? "Archive it and remove" : `Archive all ${heldChats.length} and remove`,
                    tooltip: `Archive listed conversation${heldChats.length === 1 ? "" : "s"}, then remove ${account.label}. Working ones stay.`,
                    onPress: () => void remove(heldChats.map((c) => c.agentId)),
                  }
                : { icon: "Trash2", label: "Remove", tooltip: removeCopy.tooltip, onPress: () => void remove() }),
            })}
          </Modal.Content>
        </Modal>
      ) : null}
    </Card>
  );
}

function RenameModal({
  theme,
  account,
  store,
  onClose,
}: {
  theme: Theme;
  account: AccountView;
  store: ZeroSubStore;
  onClose(): void;
}) {
  const text = useText(theme);
  const toast = useToast();
  const [label, setLabel] = useState(account.label);
  const { saving, error, setError, save } = useSave(store);
  const input = useTextInput(theme, !saving);
  const next = label.trim();
  const unchanged = next === account.label;
  const submit = () => {
    if (!next || unchanged) return;
    void save(
      () => store.rpc(renameAccount, { accountId: account.id, label: next }),
      () => {
        toast.show(`Renamed to “${next}”.`, { variant: "success" });
        onClose();
      },
    );
  };
  return (
    <Modal title="Rename account" open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content>
        <Text style={text.muted}>A short name you'll recognize in the composer, like “Work” or “Personal”.</Text>
        <Field theme={theme}>
          {input({
            value: label,
            onChangeText: (value) => {
              setLabel(value);
              setError(null);
            },
            placeholder: "Account name",
            label: "Account name",
            maxLength: 40,
            autoFocus: true,
            onSubmit: submit,
          })}
          <ErrorText theme={theme} error={error} />
        </Field>
        {next && !unchanged ? null : <Text style={text.small}>{next ? "No changes yet." : "Enter a name."}</Text>}
        {formActions(theme, {
          onCancel: onClose,
          saving,
          label: "Save",
          disabled: !next || unchanged,
          onPress: submit,
        })}
      </Modal.Content>
    </Modal>
  );
}

const Avatar = memo(function Avatar({
  theme,
  label,
  status,
}: { theme: Theme } & Pick<AccountView, "label" | "status">) {
  const c = theme.colors;
  const text = useText(theme);
  const disabled = status === "disabled";
  const initial = disabled ? "" : firstGrapheme(label.trimStart()).toUpperCase() || "?";
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        width: 32,
        height: 32,
        borderRadius: RADIUS.card,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: c.surface2,
        borderWidth: 1,
        borderColor: c.border,
      }}
    >
      {disabled ? (
        <Icon name="CirclePause" size={18} color={c.foregroundMuted} />
      ) : (
        <>
          <Text style={{ color: c.foreground, fontSize: 15, fontWeight: "700" }}>{initial}</Text>
          <View
            style={{
              position: "absolute",
              right: -3,
              bottom: -3,
              width: 11,
              height: 11,
              borderRadius: 6,
              borderWidth: 2,
              borderColor: c.surface1,
              backgroundColor:
                status === "ready"
                  ? c.statusSuccess
                  : status === "limited"
                    ? text.danger.color
                    : status === "signed_out"
                      ? text.warning.color
                      : c.foregroundMuted,
            }}
          />
        </>
      )}
    </View>
  );
});

/** A provider's or the daemon's own words, ended like a sentence. */
function sentence(message: string): string {
  return /[.!?…]$/.test(message) ? message : `${message}.`;
}

/** The daemon continues moving agents after Paseo stops waiting. */
function stillMoving(label: string): string {
  return `Moving agents for ${label}. Timelines say when each switched.`;
}
