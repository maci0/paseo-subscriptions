import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { egressText } from "../../shared/format";
import { type AccountView, HIDDEN, type StateView } from "../../shared/model";
import {
  importPiAccount,
  migrateClaudeLaunchers,
  setAccountProxy,
  setClaudeHomesDir,
  setPiHomesDir,
} from "../../shared/rpc";
import { describe, type ZeroSubStore } from "../store";
import { ACTIONS, AlertText, Button, CANCEL_TIP, ErrorText, IconButton, ROW, useText } from "../ui";
import { ApiAccountForm } from "./api-account";
import { useSave, useTextInput } from "./form";
import { VertexAccountForm } from "./vertex-account";

type Theme = PluginSurfaceProps["theme"];

/**
 * Pi accounts: Pi's own login (`~/.pi/agent`), and added accounts, each an Anthropic API key with an
 * optional base URL and proxy in its own agent directory. `ShellHint`, `HomesHint` and `ProxyModal`
 * serve other families too.
 */

/** The card's line about the account: its key and where it goes, its proxy, the address Anthropic sees, its folder and script. */
export function piCardDetails(account: AccountView): string | null {
  if (account.family !== "pi") return null;
  const api = account.api;
  const parts = [
    api ? `Key${api.keyHint ? ` …${api.keyHint}` : ""} · ${api.baseUrl ?? "Anthropic API"}` : null,
    account.proxy ? `Via ${account.proxy}` : null,
    egressText(account.egress),
    account.kind === "managed" && account.home ? `Folder: ${account.home}` : null,
    account.launcher ? `Terminal: ${account.launcher}` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Above the Pi accounts: what they are, what a proxy on them reaches, and the way to run them from a terminal. */
export function PiSectionNotes({
  theme,
  state,
  accounts,
  store,
}: {
  theme: Theme;
  state: StateView;
  accounts: AccountView[];
  store: ZeroSubStore;
}) {
  const text = useText(theme);
  return (
    <>
      <Text style={text.small}>
        Each added Pi account is an Anthropic API key, with its own base URL and proxy if you like. Its agents use that
        key for Claude models and share Pi's settings, sessions and other API keys; subscription sign-ins (/login) stay
        on the CLI login, whose files Paseo Subscriptions changes only when you edit its key or proxy on its card.
      </Text>
      <PiProxyNote theme={theme} />
      {state.piLaunchers ? (
        <ShellHint
          theme={theme}
          directory={state.piLaunchers}
          accounts={accounts}
          example="pi-<account>.sh"
          note="Each runs pi on its account with the proxy its agents use in Paseo, whatever your shell exports."
        />
      ) : null}
      {state.piHomes ? <HomesHint theme={theme} family="pi" homes={state.piHomes} store={store} /> : null}
    </>
  );
}

/**
 * What a proxy set on a Pi card does and doesn't reach: it goes to the agents Paseo Subscriptions routes as
 * environment variables, and to Pi elsewhere as its `httpProxy` setting and through the scripts.
 */
function PiProxyNote({ theme }: { theme: Theme }) {
  const text = useText(theme);
  const points = [
    "Pi agents Paseo starts or reopens on the account get it as https_proxy, HTTPS_PROXY, http_proxy and HTTP_PROXY, ahead of httpProxy in Pi's settings. Every request they make goes through it, Anthropic's and other providers' alike; only localhost, 127.0.0.1 and ::1 stay direct.",
    "Agents already running keep the network they started with until they reopen.",
    "It's also written as httpProxy in Pi's settings: an added account's in the settings.json of its folder, and Pi's own login's in ~/.pi/agent/settings.json once you set one on its card (added accounts without a proxy of their own share it). So pi started anywhere else goes through it too, but only when its environment names no proxy of its own, and a NO_PROXY there can still send Anthropic's requests around it. An account's pi-<account>.sh script sets the same variables as its agents get, so it doesn't depend on that.",
    "An agent whose routing doesn't answer in time (Paseo Subscriptions stopped, say) opens without it, on the CLI login.",
    "The IP on a card is the address Anthropic sees through that account's proxy. If this machine already sends everything through a system-wide or TUN proxy, going direct can show the same address, so give each key a proxy with its own exit to tell them apart.",
  ];
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10, paddingHorizontal: 2 }}>
      <Icon name="Globe" size={15} color={theme.colors.foregroundMuted} />
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={text.strong}>About proxies on Pi accounts</Text>
        {points.map((point) => (
          <Text key={point} style={text.small}>
            {`• ${point}`}
          </Text>
        ))}
      </View>
    </View>
  );
}

/** The line to put the scripts' directory on `PATH`, and the scripts there. */
export function ShellHint({
  theme,
  directory,
  accounts,
  example,
  migration,
  note,
}: {
  theme: Theme;
  directory: string;
  accounts: AccountView[];
  /** What a script is called, shown while there's none. */
  example: string;
  migration?: { directory: string; store: ZeroSubStore };
  /** What else to know about the scripts. */
  note: string;
}) {
  const text = useText(theme);
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  async function migrate() {
    if (!migration || saving) return;
    setSaving(true);
    try {
      await migration.store.rpc(migrateClaudeLaunchers, {});
      await migration.store.refresh();
      toast.show("Scripts ready. Copy the new PATH line to your shell profile.", { variant: "success" });
    } catch (error) {
      toast.error(describe(error));
    } finally {
      setSaving(false);
    }
  }
  // Readable when the path needs no quoting, nearly always.
  const line = /^[\w./~+@%-]+$/.test(directory)
    ? `export PATH="${directory}:$PATH"`
    : `export PATH='${directory.replace(/'/g, "'\\''")}':"$PATH"`;
  const commands = accounts.flatMap((account) => (account.launcher ? [account.launcher] : []));
  const copy = useCallback(async () => {
    try {
      await copyText(line);
      toast.show("Copied", { variant: "success" });
    } catch {
      toast.error("Couldn't copy. Select the text and copy it yourself.");
    }
  }, [line, toast]);
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10, paddingHorizontal: 2 }}>
      <Icon name="SquareTerminal" size={15} color={theme.colors.foregroundMuted} />
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={text.small}>
          Add this line to your shell profile once. Run {commands.length > 0 ? commands.join(", ") : example}. {note}
        </Text>
        <Text selectable style={[text.small, { color: theme.colors.foreground }]}>
          {line}
        </Text>
        {migration ? (
          <View style={{ alignItems: "flex-start", gap: 4 }}>
            <Text style={text.small}>
              Keep scripts separate from credentials in {migration.directory}. Your current PATH will still work.
            </Text>
            <Button
              theme={theme}
              size="small"
              label="Migrate scripts"
              tooltip="Keep both folders in sync without editing your shell profile"
              busy={saving}
              onPress={() => void migrate()}
            />
          </View>
        ) : null}
      </View>
      <IconButton
        theme={theme}
        icon="Copy"
        label="Copy"
        tooltip="Copy the line for your shell profile"
        onPress={() => void copy()}
      />
    </View>
  );
}

/** What the folder setting says for each family whose added accounts' folders Paseo Subscriptions keeps outside its own. */
const HOMES_COPY = {
  claude: {
    name: "Claude",
    holds: "sign-in, settings and proxy",
    variable: "CLAUDE_CONFIG_DIR",
    setUp: "signed in",
    runner: "a Claude agent or a terminal",
    leftBehind: "its folder, sign-in and script stay",
    rpc: setClaudeHomesDir,
  },
  pi: {
    name: "Pi",
    holds: "key, proxy and settings",
    variable: "PI_CODING_AGENT_DIR",
    setUp: "set up",
    runner: "a Pi agent or a terminal",
    leftBehind: "its folder, key and script stay",
    rpc: setPiHomesDir,
  },
} as const;

type HomesFamily = keyof typeof HOMES_COPY;
type HomesState = NonNullable<StateView["piHomes"]>;

/** Where a family's added accounts' folders are kept, and the way to keep them somewhere else. */
export function HomesHint({
  theme,
  family,
  homes,
  store,
}: {
  theme: Theme;
  family: HomesFamily;
  homes: HomesState;
  store: ZeroSubStore;
}) {
  const text = useText(theme);
  const [editing, setEditing] = useState(false);
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10, paddingHorizontal: 2 }}>
      <Icon name="FolderOpen" size={15} color={theme.colors.foregroundMuted} />
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={text.small}>
          Each added account keeps its {HOMES_COPY[family].holds} in a folder of its own in
        </Text>
        <Text selectable style={[text.small, { color: theme.colors.foreground }]}>
          {homes.dir}
        </Text>
      </View>
      <IconButton
        theme={theme}
        icon="FolderPen"
        label="Change where accounts are kept"
        tooltip="Keep the accounts' folders somewhere else; they move there"
        tooltipAlign="end"
        onPress={() => setEditing(true)}
      />
      {editing ? (
        <HomesModal theme={theme} family={family} homes={homes} store={store} onClose={() => setEditing(false)} />
      ) : null}
    </View>
  );
}

function HomesModal({
  theme,
  family,
  homes,
  store,
  onClose,
}: {
  theme: Theme;
  family: HomesFamily;
  homes: HomesState;
  store: ZeroSubStore;
  onClose(): void;
}) {
  const copy = HOMES_COPY[family];
  const text = useText(theme);
  const toast = useToast();
  const { saving, error, save } = useSave(store);
  const input = useTextInput(theme, !saving);
  const [dir, setDir] = useState(homes.isDefault ? "" : homes.dir);
  const typed = dir.trim();
  const changed = typed === "" ? !homes.isDefault : typed !== homes.dir;
  const submit = () => {
    if (!changed) return;
    void save(
      () => store.rpc(copy.rpc, { dir: typed }),
      (result) => {
        const moving =
          result.moving > 0
            ? ` · ${result.moving} account${result.moving === 1 ? "" : "s"} move${result.moving === 1 ? "s" : ""} there once nothing runs on ${result.moving === 1 ? "it" : "them"}`
            : "";
        toast.show(`${copy.name} accounts are kept in ${result.dir} now${moving}`, {
          variant: "success",
          durationMs: 5_000,
        });
        onClose();
      },
    );
  };
  return (
    <Modal title={`Where ${copy.name} accounts are kept`} open onOpenChange={(open) => (open ? undefined : onClose())}>
      <Modal.Content>
        <Text style={text.muted}>
          {`Now: ${homes.dir}. Each added account has a folder of its own there (its ${copy.variable}), named after it like its script, with its ${copy.holds}; new ones are ${copy.setUp} inside Paseo Subscriptions's own folder, then moved there.`}
        </Text>
        <Text style={text.muted}>
          {`Saving another folder moves every account kept here, and any still in Paseo Subscriptions's own folder, to it. Each moves once nothing runs on it: ${copy.runner} using it holds it back until it stops. Removing an account later only takes it out of Paseo Subscriptions; ${copy.leftBehind}.`}
        </Text>
        {input({
          value: dir,
          onChangeText: setDir,
          placeholder: homes.isDefault ? homes.dir : "Default folder",
          label: `Folder for ${copy.name} accounts`,
          maxLength: 1024,
          autoFocus: true,
          onSubmit: submit,
        })}
        <ErrorText theme={theme} error={error} />
        <View style={ACTIONS}>
          <Button
            theme={theme}
            label="Cancel"
            tooltip="Keep the current folder"
            tooltipAlign="end"
            disabled={saving}
            onPress={onClose}
          />
          <Button
            theme={theme}
            tone="primary"
            label="Save"
            tooltip="Keep the accounts here"
            tooltipAlign="end"
            busy={saving}
            disabled={!changed}
            onPress={submit}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}

/** Adds back a Pi account from the folder Paseo Subscriptions kept when it was removed (its key, base URL and proxy are in it). */
function FolderForm({
  theme,
  store,
  onDone,
  onCancel,
  onSaving,
}: {
  theme: Theme;
  store: ZeroSubStore;
  onDone(): void;
  onCancel(): void;
  onSaving(saving: boolean): void;
}) {
  const text = useText(theme);
  const { saving, error, save } = useSave(store, onSaving);
  const input = useTextInput(theme, !saving);
  const [path, setPath] = useState("");
  const submit = () => {
    if (path.trim()) void save(() => store.rpc(importPiAccount, { path: path.trim() }), onDone);
  };
  return (
    <View style={{ gap: 12 }}>
      <Text style={text.small}>
        A Pi account removed here keeps its folder, with its key, base URL and proxy in its zerosub.json. Type the
        folder's full path to add it back as it was; it's named after the folder, and you can rename it.
      </Text>
      {input({
        value: path,
        onChangeText: setPath,
        placeholder: "~/.pi-config/pi-work",
        label: "Folder",
        maxLength: 1024,
        autoFocus: true,
        onSubmit: submit,
      })}
      <ErrorText theme={theme} error={error} />
      <View style={ACTIONS}>
        <Button
          theme={theme}
          label="Cancel"
          tooltip={CANCEL_TIP}
          tooltipAlign="end"
          disabled={saving}
          onPress={onCancel}
        />
        <Button
          theme={theme}
          tone="primary"
          label="Add account"
          tooltip="Add the account in this folder back"
          tooltipAlign="end"
          busy={saving}
          disabled={!path.trim()}
          onPress={submit}
        />
      </View>
    </View>
  );
}

const PI_MODES = [
  {
    mode: "api",
    label: "API key",
    title: "Add Pi API account",
    tooltip: "Add an Anthropic API key as a new account",
  },
  {
    mode: "folder",
    label: "A folder set up already",
    title: "Add a Pi account's folder back",
    tooltip: "Add back an account removed earlier, from the folder Paseo Subscriptions kept",
  },
  {
    mode: "vertex",
    label: "Vertex AI",
    title: "Add Vertex AI account",
    tooltip: "Use a Google Cloud service account",
  },
] as const;

/** Adds a Pi account: an Anthropic API key, the folder of one removed before, or Vertex AI. */
export function AddPiAccountModal({ theme, store, onClose }: { theme: Theme; store: ZeroSubStore; onClose(): void }) {
  const toast = useToast();
  const [mode, setMode] = useState<(typeof PI_MODES)[number]["mode"]>("api");
  const done = () => {
    toast.show("Pi account added. Pick it from a Pi agent's account button, or make it the default.", {
      variant: "success",
    });
    onClose();
  };
  const [saving, setSaving] = useState(false);
  const form = { theme, store, onCancel: onClose, onSaving: setSaving };
  return (
    <Modal
      title={PI_MODES.find((entry) => entry.mode === mode)?.title ?? "Add Pi account"}
      open
      onOpenChange={(open) => (open ? undefined : onClose())}
    >
      <Modal.Content>
        <View style={ROW}>
          {PI_MODES.map((entry) => (
            <Button
              key={entry.mode}
              theme={theme}
              size="small"
              tone={entry.mode === mode ? "primary" : "secondary"}
              pressed={entry.mode === mode}
              label={entry.label}
              tooltip={entry.tooltip}
              tooltipAlign="start"
              disabled={saving}
              onPress={() => setMode(entry.mode)}
            />
          ))}
        </View>
        {mode === "vertex" ? (
          <VertexAccountForm {...form} family="pi" onDone={onClose} />
        ) : mode === "api" ? (
          <ApiAccountForm {...form} family="pi" onDone={done} />
        ) : (
          <FolderForm {...form} onDone={done} />
        )}
      </Modal.Content>
    </Modal>
  );
}

/** Sets or clears an account's proxy (a CLI login's too). */
export function ProxyModal({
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
  const { saving, error, save } = useSave(store);
  const input = useTextInput(theme, !saving);
  // The box starts with the current proxy, its password hidden: a change is only saved with the password typed in full.
  const current = account.proxy ?? "";
  const [proxy, setProxy] = useState(current);
  const typed = proxy.trim();
  const hidden = typed.includes(HIDDEN);
  // Main's settings can outrank a proxy set here for Claude's CLI login: it's set there instead.
  const blocked = account.proxyBlocked;
  const changed = typed !== "" && typed !== current && !hidden && !blocked;
  // The proxy it goes through without its own: what the empty box shows.
  const inherited = account.inheritedProxy;
  const followers =
    account.proxyFollowers.length > 0
      ? `, and so do ${account.proxyFollowers.join(", ")}, which have no proxy of their own`
      : "";
  const afterRemoval = inherited
    ? `they then go through ${inherited.proxy}, set in ${inherited.from}`
    : "they then use the network the daemon has";
  /** Which button is saving. */
  const [clearing, setClearing] = useState(false);
  const submit = (value: string) => {
    setClearing(!value);
    void save(
      () => store.rpc(setAccountProxy, { accountId: account.id, proxy: value }),
      (result) => {
        toast.show(
          result.proxy ? `${account.label} now uses ${result.proxy}` : `${account.label} no longer uses a proxy`,
          { variant: "success" },
        );
        onClose();
      },
    );
  };
  return (
    <Modal title={`Proxy for ${account.label}`} open onOpenChange={(open) => (open ? undefined : onClose())}>
      <Modal.Content>
        <Text style={text.muted}>
          {account.proxy
            ? `Now: ${account.proxy}${account.proxyFile ? `, set in ${account.proxyFile}` : ""}.`
            : inherited
              ? `Now: no proxy of its own; it goes through ${inherited.proxy}, set in ${inherited.from}.`
              : "Now: no proxy of its own; it uses the network the daemon has."}
          {blocked
            ? null
            : account.family === "claude"
              ? account.proxyFile
                ? ` Saving changes it there, so plain claude in a terminal uses it too${followers}. Removing it takes it out of there, and ${afterRemoval}. Agents started afterwards use the new setting; running ones keep theirs until they reopen.`
                : account.kind === "main"
                  ? " Agents started after saving use the new setting; running ones keep theirs until they reopen. Plain claude in a terminal doesn't: it goes the way ~/.claude/settings.json and your shell say."
                  : " Its agents started after saving use the new setting; running ones keep theirs until they reopen. It's kept in the env of its folder's settings.json, so Claude Code started on that folder uses it too."
              : account.family === "antigravity"
                ? " Its agents started after saving use the new setting; running ones keep theirs until they reopen."
                : account.kind === "main"
                  ? ` Saving writes it as httpProxy in ~/.pi/agent/settings.json, so plain pi uses it too unless its environment names a proxy${followers || ", and so do added accounts without a proxy of their own"}. Pi agents started afterwards use the new setting; running ones keep theirs until they reopen.`
                  : " Its Pi agents started after saving use the new setting, for every request they make; running ones keep theirs until they reopen. It's also httpProxy in the settings of its folder, and its script uses it."}
        </Text>
        {blocked ? <AlertText theme={theme}>{blocked}</AlertText> : null}
        {blocked ? null : (
          <>
            {input({
              value: proxy,
              onChangeText: setProxy,
              placeholder: inherited?.proxy ?? "http://host:port",
              label: "Proxy URL",
              maxLength: 2048,
              autoFocus: true,
              onSubmit: () => (changed ? submit(typed) : undefined),
            })}
            <Text style={text.small}>
              {hidden
                ? `${HIDDEN} hides the proxy's password: type it in full to save a change.`
                : "http:// or https://, with user:password@ if the proxy needs it."}
            </Text>
          </>
        )}
        <ErrorText theme={theme} error={error} />
        <View style={ACTIONS}>
          <Button
            theme={theme}
            label={blocked ? "Close" : "Cancel"}
            tooltip={blocked ? "Close" : "Keep the current proxy"}
            tooltipAlign="end"
            disabled={saving}
            onPress={onClose}
          />
          {account.proxy && !blocked ? (
            <Button
              theme={theme}
              label="Remove proxy"
              tooltip={
                account.proxyFile ? `Take the proxy out of ${account.proxyFile}` : "Stop using a proxy of its own"
              }
              tooltipAlign="end"
              busy={saving && clearing}
              disabled={saving}
              onPress={() => submit("")}
            />
          ) : null}
          {blocked ? null : (
            <Button
              theme={theme}
              tone="primary"
              label="Save"
              tooltip="Use this proxy for the account"
              tooltipAlign="end"
              busy={saving && !clearing}
              disabled={!changed || saving}
              onPress={() => submit(typed)}
            />
          )}
        </View>
      </Modal.Content>
    </Modal>
  );
}
