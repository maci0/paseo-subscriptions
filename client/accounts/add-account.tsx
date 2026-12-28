import { openExternalUrl, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { copyText, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { formatPlan, paidStandIn } from "../../shared/format";
import { type AccountView, FAMILY_LABEL, type Family, type LoginMethod, type LoginView } from "../../shared/model";
import { cancelLogin, importAccount, startLogin, submitLoginCode } from "../../shared/rpc";
import { MONO } from "../colors";
import { describe, useStore, type ZeroSubStore } from "../store";
import { ACTIONS, AlertText, Button, CANCEL_TIP, ErrorText, RADIUS, ROW, targetSize, useText } from "../ui";
import { ApiAccountForm } from "./api-account";
import { AzureAccountForm } from "./azure-account";
import { BedrockAccountForm } from "./bedrock-account";
import { useSave, useTextInput } from "./form";
import { SessionsSwitch } from "./sessions-switch";
import { VertexAccountForm } from "./vertex-account";

type Theme = PluginSurfaceProps["theme"];

export function AddAccountModal({
  theme,
  layout,
  host,
  multiHost,
  store,
  family,
  accountId,
  scope,
  onClose,
}: {
  theme: Theme;
  layout: PluginSurfaceProps["layout"];
  host: PluginSurfaceProps["host"];
  /** Identify the destination host in multi-host apps. */
  multiHost: boolean;
  store: ZeroSubStore;
  family: Family;
  accountId?: string;
  /** With `accountId`, sign that Claude account in for this provider-owned config folder. */
  scope?: string;
  onClose(): void;
}) {
  const text = useText(theme);
  const { state } = useStore(store);
  // A browser sign-in finishes by redirecting to `localhost` on the host, so it only
  // works from a browser there, and never on hosts without a desktop (servers, containers).
  // Phones start with a code; the browser stays on offer for someone at the host.
  const mobile = layout.platform === "ios" || layout.platform === "android";
  const hostBrowser = state?.browserSignIn !== false;
  const [method, setMethod] = useState<LoginMethod>(
    family !== "antigravity" && family !== "muse" && hostBrowser && !mobile ? "browser" : "code",
  );
  const [loginId, setLoginId] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  // A new Claude account can get its own proxy first, so the sign-in itself goes through it.
  const askProxy = family === "claude" && !accountId;
  const [proxy, setProxy] = useState("");
  // And it can start on the default sessions folder (see `SessionsSwitch`).
  const [shareSessions, setShareSessions] = useState(false);
  const [proxyDone, setProxyDone] = useState(!askProxy);
  // How the account connects is asked first (see `ModeStep`).
  const askMode = askProxy || ((family === "codex" || family === "antigravity") && !accountId);
  const [mode, setMode] = useState<"ask" | Mode>(askMode ? "ask" : "subscription");
  const [added, setAdded] = useState<{ id: string; warning: string | null } | null>(null);
  const onAdded = (id: string, warning: string | null = null) => setAdded({ id, warning });
  // Number starts and accept only the latest response.
  const attempt = useRef(0);
  /** A sign-in was started for the proxy step as it was last left. */
  const started = useRef(false);
  const closed = useRef(false);
  const [starting, setStarting] = useState(false);

  const begin = useCallback(
    async (next: LoginMethod) => {
      const mine = ++attempt.current;
      setStarting(true);
      setStartError(null);
      setLoginId(null);
      try {
        const login = await store.rpc(startLogin, {
          family,
          accountId,
          method: next,
          proxy: askProxy && proxy.trim() ? proxy.trim() : undefined,
          shareSessions: askProxy && shareSessions ? true : undefined,
          scope: accountId ? scope : undefined,
        });
        // The modal closed (or a newer start replaced this one) before the daemon answered.
        if (closed.current || mine !== attempt.current) {
          void store.rpc(cancelLogin, { loginId: login.id }).catch(() => undefined);
          return;
        }
        setLoginId(login.id);
      } catch (error) {
        if (!closed.current && mine === attempt.current) setStartError(describe(error));
      } finally {
        if (!closed.current && mine === attempt.current) setStarting(false);
      }
    },
    [store, family, accountId, askProxy, proxy, shareSessions, scope],
  );

  useEffect(() => {
    if (!proxyDone || mode !== "subscription" || started.current) return;
    started.current = true;
    void begin(method);
  }, [proxyDone, mode, begin, method]);

  const tryAgain = (
    <Button
      theme={theme}
      tone="primary"
      icon="RefreshCw"
      label="Restart sign-in"
      tooltip="Start the sign-in again"
      tooltipAlign="end"
      busy={starting}
      disabled={starting}
      onPress={() => void begin(method)}
    />
  );
  // The daemon drops a login some time after it ends; what it last said stays on screen.
  const lastLogin = useRef<LoginView | null>(null);
  const known = state?.logins.find((entry) => entry.id === loginId);
  if (known) lastLogin.current = known;
  const last = lastLogin.current?.id === loginId ? lastLogin.current : null;
  const login: LoginView | null =
    last && !known && !isOver(last)
      ? { ...last, step: "failed", message: "The host ended this sign-in. Start it again." }
      : last;
  const targetId = accountId ?? login?.accountId;
  const account = targetId ? state?.accounts.find((entry) => entry.id === targetId) : undefined;
  const finished = login !== null && isOver(login);
  const signingIn = mode === "subscription" && proxyDone && !startError && !finished;
  useEffect(() => (signingIn ? store.watchClosely() : undefined), [store, signingIn]);

  const close = useCallback(() => {
    closed.current = true;
    if (loginId && !finished) void store.rpc(cancelLogin, { loginId }).catch(() => undefined);
    onClose();
  }, [loginId, finished, store, onClose]);

  // Claude's flow serves both links at once; ChatGPT and Grok need a fresh flow to switch.
  const switchMethod = useCallback(
    (next: LoginMethod) => {
      setMethod(next);
      if (family !== "claude") void begin(next);
    },
    [family, begin],
  );

  const [saving, setSaving] = useState(false);
  const backToMode = useCallback(() => setMode("ask"), []);
  const doneRow = (
    <View style={ACTIONS}>
      <Button
        theme={theme}
        tone="primary"
        label="Done"
        tooltip="Close this window"
        tooltipAlign="end"
        onPress={onClose}
      />
    </View>
  );

  // Offered once a sign-in failed: back to the proxy step, and a new sign-in after it.
  const changeProxy = askProxy ? (
    <Button
      theme={theme}
      label="Change proxy"
      tooltip="Go back and change the proxy for this account"
      tooltipAlign="end"
      onPress={() => {
        started.current = false;
        setLoginId(null);
        setStartError(null);
        setProxyDone(false);
      }}
    />
  ) : null;

  const azure = family === "codex";
  const title = accountId
    ? scope
      ? `Sign in for ${scope}`
      : "Sign in again"
    : mode === "vertex"
      ? "Add Vertex AI account"
      : mode === "bedrock"
        ? "Add AWS Bedrock account"
        : mode === "openai"
          ? "Add OpenAI API account"
          : mode === "api"
            ? azure
              ? "Add Azure OpenAI account"
              : `Add ${FAMILY_LABEL[family]} API account`
            : mode === "import"
              ? "Add a signed-in folder"
              : `Add ${FAMILY_LABEL[family]} account`;
  const usableFrom = `New ${FAMILY_LABEL[family]} agents${multiHost ? ` on ${host.label}` : ""} can use it, and you can move an agent to it from the account button in the message box.`;
  let body: ReactNode;
  if (mode === "ask") {
    body = (
      <ModeStep
        theme={theme}
        family={family === "antigravity" ? family : azure ? "codex" : "claude"}
        autoSwitch={state?.autoSwitch ?? true}
        paidFallback={state?.paidApiFallback ?? false}
        onChoose={setMode}
        onCancel={close}
      />
    );
  } else if (added) {
    const shown = state?.accounts.find((entry) => entry.id === added.id);
    body = (
      <>
        <Text style={text.heading}>Account added</Text>
        <Text style={text.body}>
          {mode === "import" ? (
            <>
              {shown ? describeAccount(shown) : "The account"} is ready, signed in as it was. {usableFrom}
            </>
          ) : (
            <>
              {shown?.label ?? "The account"} is ready. Make it the default, or pick it for an agent from the account
              button in the message box;{" "}
              {shown && paidStandIn(shown) && state?.paidApiFallback
                ? `Paseo Subscriptions moves agents onto it by itself only when every ${azure ? "ChatGPT" : "Claude"} subscription account is out.`
                : "Paseo Subscriptions never moves agents onto it by itself."}
            </>
          )}
        </Text>
        {added.warning ? (
          <AlertText theme={theme} tone="warning">
            {added.warning}
          </AlertText>
        ) : null}
        {doneRow}
      </>
    );
  } else if (mode === "import") {
    body = <ImportStep theme={theme} store={store} onDone={onAdded} onCancel={close} onBack={backToMode} />;
  } else if (mode !== "subscription") {
    const form = { theme, store, onCancel: close, onSaving: setSaving };
    const paidFallback = state?.paidApiFallback ?? false;
    body = (
      <>
        <View style={ROW}>
          <Button
            theme={theme}
            label="Back"
            tooltip="Choose a different way to connect"
            tooltipAlign="start"
            disabled={saving}
            onPress={backToMode}
          />
        </View>
        {mode === "vertex" ? (
          <VertexAccountForm {...form} family={family === "antigravity" ? family : "claude"} onDone={onClose} />
        ) : mode === "bedrock" ? (
          <BedrockAccountForm {...form} paidFallback={paidFallback} onDone={onAdded} />
        ) : mode === "api" && azure ? (
          <AzureAccountForm {...form} paidFallback={paidFallback} onDone={onAdded} />
        ) : (
          <ApiAccountForm {...form} family={family} onDone={(id) => onAdded(id)} />
        )}
      </>
    );
  } else if (!proxyDone) {
    body = (
      <ProxyStep
        theme={theme}
        proxy={proxy}
        onChange={setProxy}
        shareSessions={shareSessions}
        onShareSessions={setShareSessions}
        onCancel={close}
        onBack={backToMode}
        onContinue={() => setProxyDone(true)}
      />
    );
  } else if (startError) {
    body = (
      <>
        <ErrorText theme={theme} error={startError} />
        <View style={ACTIONS}>
          <Button theme={theme} label="Close" tooltip="Close sign-in" tooltipAlign="end" onPress={close} />
          {changeProxy}
          {tryAgain}
        </View>
      </>
    );
  } else if (!login || login.step === "starting" || login.step === "verifying") {
    body = (
      <>
        <Waiting theme={theme} label={login?.step === "verifying" ? "Checking your account…" : "Preparing sign-in…"} />
        <View style={ACTIONS}>
          <Button
            theme={theme}
            label="Cancel sign-in"
            tooltip="Close and cancel this sign-in"
            tooltipAlign="end"
            onPress={close}
          />
        </View>
      </>
    );
  } else if (login.step === "waiting") {
    body = (
      <SignInSteps
        theme={theme}
        store={store}
        login={login}
        family={family}
        method={method}
        browserUsable={hostBrowser}
        onSwitch={switchMethod}
        onCancel={close}
      />
    );
  } else if (login.step === "done") {
    const who = account ? describeAccount(account) : "The account";
    body = (
      <>
        <Text style={text.heading}>{accountId ? "Signed in" : "Account added"}</Text>
        <Text style={text.body}>{accountId ? who : `${who} is ready. ${usableFrom}`}</Text>
        {doneRow}
      </>
    );
  } else {
    body = (
      <>
        {login.step === "failed" ? (
          <ErrorText theme={theme} error={login.message ?? "Sign-in failed."} />
        ) : (
          <Text style={text.muted}>{login.message ?? "Sign-in was canceled."}</Text>
        )}
        <View style={ACTIONS}>
          <Button theme={theme} label="Close" tooltip="Close sign-in" tooltipAlign="end" onPress={close} />
          {changeProxy}
          {tryAgain}
        </View>
      </>
    );
  }

  return (
    <Modal title={title} open onOpenChange={(open) => !open && close()}>
      <Modal.Content>
        {accountId && account && !finished ? (
          <Text style={text.body}>
            Sign in as {account.email || account.label}
            {multiHost ? ` on ${host.label}` : ""}. For a different account, choose Add.
          </Text>
        ) : null}
        {multiHost && !accountId && login?.step !== "done" ? (
          <Text style={text.small}>Adds the account on {host.label} only. Other hosts sign in separately.</Text>
        ) : null}
        {body}
      </Modal.Content>
    </Modal>
  );
}

export function SignInSteps({
  theme,
  store,
  login,
  family,
  method,
  browserUsable,
  onSwitch,
  onCancel,
}: {
  theme: Theme;
  store: ZeroSubStore;
  login: LoginView;
  family: Family;
  method: LoginMethod;
  /** Offer browser sign-in when the host browser can finish it. */
  browserUsable: boolean;
  onSwitch(method: LoginMethod): void;
  onCancel?: () => void;
}) {
  const text = useText(theme);
  const toast = useToast();
  const [code, setCode] = useState("");
  // The dialog itself says how a sign-in ended, and one canceled meanwhile isn't news.
  const { saving, error, save } = useSave(store, undefined, false);
  const input = useTextInput(theme, !saving);

  const pasteFlow =
    (family === "claude" || family === "antigravity") && (method === "code" || !login.url) && Boolean(login.codeUrl);
  const link = pasteFlow ? login.codeUrl : (login.url ?? login.codeUrl);
  // Signing in on claude.ai, chatgpt.com, or Meta's device page leaves that browser signed in as the
  // added account; a private window keeps the sign-in apart, so copying the link comes first.
  const privateWindow = family === "claude" || family === "codex" || family === "muse";

  const open = useCallback(() => {
    if (link) void openExternalUrl(link).catch((error: unknown) => toast.error(describe(error)));
  }, [link, toast]);
  const copy = useCallback(
    async (value: string, what: string) => {
      try {
        await copyText(value);
        toast.show(`${what} copied`, { variant: "success" });
      } catch {
        toast.error("Couldn't copy. Select the text and copy it yourself.");
      }
    },
    [toast],
  );
  const submit = () => {
    const value = code.trim();
    if (value) void save(() => store.rpc(submitLoginCode, { loginId: login.id, code: value }));
  };

  const service = family === "codex" ? "ChatGPT" : FAMILY_LABEL[family];
  const canSwitch =
    family !== "antigravity" &&
    family !== "muse" &&
    browserUsable &&
    (family !== "claude" || (Boolean(login.url) && Boolean(login.codeUrl)));
  const switchLabel = method === "code" ? "Use the host browser instead" : "Use a code on another device";
  return (
    <View style={{ gap: 16 }}>
      <Step theme={theme} number={1} title={`Open the ${service} sign-in page`}>
        <Text style={text.muted}>
          {pasteFlow || login.userCode || family === "muse"
            ? "Sign in on any device, including your phone."
            : "Use a browser on the computer running Paseo. Sign-in finishes automatically."}
        </Text>
        {privateWindow && link ? (
          <>
            <Text selectable numberOfLines={2} style={text.small}>
              {link}
            </Text>
            <Text style={text.muted}>Open the link in a private window to keep your current browser sign-in.</Text>
          </>
        ) : null}
        <View style={ROW}>
          {privateWindow ? (
            <>
              <Button
                theme={theme}
                tone="primary"
                icon="Copy"
                label="Copy link"
                tooltip="Copy the sign-in link to open in a private window"
                tooltipAlign="start"
                disabled={!link}
                onPress={() => (link ? void copy(link, "Link") : undefined)}
              />
              <Button
                theme={theme}
                icon="ExternalLink"
                label="Open in browser"
                tooltip={`Open the sign-in page in your browser. Your browser will stay signed in to ${service} with this account.`}
                tooltipAlign="start"
                disabled={!link}
                onPress={open}
              />
            </>
          ) : (
            <>
              <Button
                theme={theme}
                tone="primary"
                icon="ExternalLink"
                label="Open sign-in page"
                tooltip={`Open the ${service} sign-in page in your browser`}
                tooltipAlign="start"
                disabled={!link}
                onPress={open}
              />
              {link ? (
                <Button
                  theme={theme}
                  icon="Copy"
                  label="Copy link"
                  tooltip="Copy the sign-in link, for example to open it on another device"
                  tooltipAlign="start"
                  onPress={() => void copy(link, "Link")}
                />
              ) : null}
            </>
          )}
        </View>
      </Step>

      {login.userCode ? (
        <Step
          theme={theme}
          number={2}
          title={family === "muse" ? "Check that the page shows this code" : "Enter this code on that page"}
        >
          <Text selectable style={text.mono}>
            {login.userCode}
          </Text>
          <View style={ROW}>
            <Button
              theme={theme}
              icon="Copy"
              label="Copy code"
              tooltip="Copy the code to enter on the sign-in page"
              tooltipAlign="start"
              onPress={() => void copy(login.userCode ?? "", "Code")}
            />
          </View>
          {family === "codex" ? (
            <Text style={text.small}>
              If the page says code sign-in is off, turn on device code sign-in in ChatGPT → Settings → Security (or ask
              your workspace admin), then try again.
            </Text>
          ) : null}
        </Step>
      ) : null}

      {pasteFlow ? (
        <Step theme={theme} number={2} title="Paste the code shown after you sign in">
          {input({
            value: code,
            onChangeText: setCode,
            placeholder: "Paste code",
            label: "Sign-in code",
            maxLength: 4096,
            onSubmit: submit,
          })}
          <ErrorText theme={theme} error={error} />
          <View style={ROW}>
            <Button
              theme={theme}
              tone="primary"
              label="Continue"
              tooltip="Finish signing in with the pasted code"
              tooltipAlign="start"
              busy={saving}
              disabled={!code.trim()}
              onPress={submit}
            />
          </View>
        </Step>
      ) : (
        <Waiting theme={theme} label="Waiting for you to finish signing in…" />
      )}

      {login.message ? <Text style={text.small}>{login.message}</Text> : null}

      {canSwitch || onCancel ? (
        <View style={canSwitch ? [ROW, { alignItems: "center", justifyContent: "space-between" }] : ACTIONS}>
          {canSwitch ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={switchLabel}
              onPress={() => onSwitch(method === "code" ? "browser" : "code")}
              style={{ justifyContent: "center", minHeight: targetSize(36) }}
            >
              <Text style={[text.muted, { color: theme.colors.accent, fontWeight: "600" }]}>{switchLabel}</Text>
            </Pressable>
          ) : null}
          {onCancel ? (
            <Button
              theme={theme}
              label="Cancel sign-in"
              tooltip="Close and cancel this sign-in"
              tooltipAlign="end"
              onPress={onCancel}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function Step({
  theme,
  number,
  title,
  children,
}: {
  theme: Theme;
  number: number;
  title: string;
  children: ReactNode;
}) {
  const text = useText(theme);
  return (
    <View style={{ flexDirection: "row", gap: 12 }}>
      <View
        style={{
          width: 24,
          height: 24,
          borderRadius: RADIUS.pill,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: theme.colors.surface2,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontFamily: MONO, fontSize: 12, fontWeight: "700" }}>
          {number}
        </Text>
      </View>
      <View style={{ flex: 1, gap: 8 }}>
        <Text style={text.strong}>{title}</Text>
        {children}
      </View>
    </View>
  );
}

function isOver({ step }: LoginView): boolean {
  return step === "done" || step === "failed" || step === "canceled";
}

/** "work (work@acme.com) · Max". */
function describeAccount(account: AccountView): string {
  return `${account.label}${account.email && account.email !== account.label ? ` (${account.email})` : ""}${
    account.plan ? ` · ${formatPlan(account.plan)}` : ""
  }`;
}

type Mode = "subscription" | "api" | "openai" | "import" | "bedrock" | "vertex";

/** How a new account connects; the choices offered depend on the family. */
function ModeStep({
  theme,
  family,
  autoSwitch,
  paidFallback,
  onChoose,
  onCancel,
}: {
  theme: Theme;
  family: "claude" | "codex" | "antigravity";
  /** Agents move off an account at its limit by themselves only with automatic switching on. */
  autoSwitch: boolean;
  /** Paid API accounts may take over automatically once all subscriptions are exhausted. */
  paidFallback: boolean;
  onChoose(mode: Mode): void;
  onCancel(): void;
}) {
  const text = useText(theme);
  const claude = family === "claude";
  const used = paidFallback
    ? `used by itself only when every ${claude ? "Claude" : "ChatGPT"} subscription account is out, or when you choose it.`
    : "used only when you choose it.";
  const tracked = `Usage limits are tracked${
    autoSwitch
      ? " and agents move between accounts automatically."
      : "; turn on automatic switching to have agents move between accounts by themselves."
  }`;
  const vertex: [Mode, string, string] = [
    "vertex",
    "Vertex AI",
    "Use a Google Cloud service account. Billed per use when selected.",
  ];
  const choices: [Mode, string, string][] = claude
    ? [
        ["subscription", "Claude subscription", `Sign in with a Claude Pro or Max account. ${tracked}`],
        [
          "api",
          "API key or token",
          `An Anthropic API key, or a key for another endpoint via its base URL. Billed per use; ${
            paidFallback
              ? "one on Anthropic's own API is used by itself only when every Claude subscription account is out, or when you choose it; one for another endpoint only when you choose it."
              : used
          }`,
        ],
        [
          "import",
          "A folder that's signed in already",
          "A Claude Code folder (its CLAUDE_CONFIG_DIR) signed in with a subscription: one you set up yourself, or one kept when you removed its account here. No sign-in; it stays where it is.",
        ],
        [
          "bedrock",
          "AWS Bedrock",
          `Claude Code on Amazon Bedrock in your AWS account, with the host's own AWS credentials, a profile or an access key. Billed per token; ${used}`,
        ],
        vertex,
      ]
    : family === "codex"
      ? [
          [
            "subscription",
            "ChatGPT subscription",
            `Sign in with a ChatGPT Plus, Pro, Team or Business account. ${tracked}`,
          ],
          ["openai", "OpenAI API key", `Codex on OpenAI's API with your API key. Billed per use; ${used}`],
          [
            "api",
            "Azure OpenAI (API key)",
            `Codex on your Azure OpenAI resource, with its endpoint and key. Billed per token; ${used}`,
          ],
        ]
      : [
          ["subscription", "Google sign-in", "Use your Antigravity subscription and track quota."],
          ["api", "Gateway API key", "A Gemini-compatible gateway's URL and key."],
          vertex,
        ];
  return (
    <View style={{ gap: 12 }}>
      <Text style={text.strong}>How does this account connect?</Text>
      {choices.map(([mode, title, detail]) => (
        <Choice key={mode} theme={theme} title={title} detail={detail} onPress={() => onChoose(mode)} />
      ))}
      <View style={ACTIONS}>
        <Button theme={theme} label="Cancel" tooltip={CANCEL_TIP} tooltipAlign="end" onPress={onCancel} />
      </View>
    </View>
  );
}

function Choice({ theme, title, detail, onPress }: { theme: Theme; title: string; detail: string; onPress(): void }) {
  const text = useText(theme);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${detail}`}
      onPress={onPress}
      style={{
        gap: 4,
        padding: 12,
        minHeight: targetSize(44),
        borderRadius: RADIUS.card,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <Text style={text.strong}>{title}</Text>
      <Text style={text.small}>{detail}</Text>
    </Pressable>
  );
}

/** Add an existing signed-in Claude Code folder in place. */
function ImportStep({
  theme,
  store,
  onDone,
  onCancel,
  onBack,
}: {
  theme: Theme;
  store: ZeroSubStore;
  onDone(accountId: string): void;
  onCancel(): void;
  onBack(): void;
}) {
  const text = useText(theme);
  const [path, setPath] = useState("");
  const { saving, error, save } = useSave(store);
  const input = useTextInput(theme, !saving);
  const add = () => {
    if (path.trim())
      void save(
        () => store.rpc(importAccount, { path: path.trim() }),
        ({ accountId }) => onDone(accountId),
      );
  };
  return (
    <View style={{ gap: 12 }}>
      <Text style={text.strong}>Folder on this host</Text>
      <Text style={text.muted}>
        The folder Claude Code was started with as CLAUDE_CONFIG_DIR, written the same way: its sign-in is saved under
        that exact path. Paseo Subscriptions checks who it's signed in as, and adds it unless that account is here
        already.
      </Text>
      {input({
        value: path,
        onChangeText: setPath,
        placeholder: "~/.claude-config/claude-work",
        label: "Folder to add",
        maxLength: 1024,
        autoFocus: true,
        onSubmit: add,
      })}
      <Text style={text.small}>
        A full path; ~ is your home folder. Its files are kept as they are; Paseo Subscriptions only adds what it shares
        with your other accounts. Removing the account here later only takes it out of Paseo Subscriptions again.
      </Text>
      <ErrorText theme={theme} error={error} />
      <View style={ACTIONS}>
        <Button
          theme={theme}
          label="Back"
          tooltip="Choose a different way to connect"
          tooltipAlign="end"
          disabled={saving}
          onPress={onBack}
        />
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
          tooltip="Check the folder's sign-in and add it"
          tooltipAlign="end"
          busy={saving}
          disabled={!path.trim()}
          onPress={add}
        />
      </View>
    </View>
  );
}

/** A new Claude account's proxy and sessions folder, asked before its sign-in starts. */
function ProxyStep({
  theme,
  proxy,
  onChange,
  shareSessions,
  onShareSessions,
  onCancel,
  onBack,
  onContinue,
}: {
  theme: Theme;
  proxy: string;
  onChange(proxy: string): void;
  shareSessions: boolean;
  onShareSessions(share: boolean): void;
  onCancel(): void;
  onBack(): void;
  onContinue(): void;
}) {
  const text = useText(theme);
  const input = useTextInput(theme);
  return (
    <>
      <Text style={text.strong}>Proxy for this account (optional)</Text>
      {input({
        value: proxy,
        onChangeText: onChange,
        placeholder: "http://host:port",
        label: "Proxy URL",
        maxLength: 2048,
        autoFocus: true,
        onSubmit: onContinue,
      })}
      <Text style={text.small}>
        http:// or https://, with user:password@ if the proxy needs it. The CLI signs in through it, and the account's
        agents use it too. Leave it empty to use the network the daemon has; you can set one later from the account's
        card.
      </Text>
      <SessionsSwitch value={shareSessions} onValueChange={onShareSessions} />
      <View style={ACTIONS}>
        <Button
          theme={theme}
          label="Back"
          tooltip="Choose a different way to connect"
          tooltipAlign="end"
          onPress={onBack}
        />
        <Button theme={theme} label="Cancel" tooltip={CANCEL_TIP} tooltipAlign="end" onPress={onCancel} />
        <Button
          theme={theme}
          tone="primary"
          label={proxy.trim() ? "Continue" : "Continue without a proxy"}
          tooltip="Start signing in"
          tooltipAlign="end"
          onPress={onContinue}
        />
      </View>
    </>
  );
}

function Waiting({ theme, label }: { theme: Theme; label: string }) {
  const text = useText(theme);
  return (
    <View
      accessibilityLiveRegion="polite"
      style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 6 }}
    >
      <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
      <Text style={text.muted}>{label}</Text>
    </View>
  );
}
