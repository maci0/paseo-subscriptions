import { VertexAccountForm } from "./vertex-account";
import { openExternalUrl, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { copyText, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { formatPlan, paidStandIn } from "../../shared/format";
import { type AccountView, FAMILY_LABEL, type Family, type LoginMethod, type LoginView } from "../../shared/model";
import { cancelLogin, importAccount, startLogin, submitLoginCode } from "../../shared/rpc";
import { MONO } from "../colors";
import { describe, useStore, type ZeroSubStore } from "../store";
import { Button, ErrorText, RADIUS, useText, CANCEL_TIP } from "../ui";
import { ApiAccountForm } from "./api-account";
import { useInputStyle } from "./api-price-form";
import { AzureAccountForm } from "./azure-account";
import { BedrockAccountForm } from "./bedrock-account";
import { SessionsSwitch } from "./sessions-switch";

type Theme = PluginSurfaceProps["theme"];

export function AddAccountModal({
  theme,
  layout,
  host,
  multiHost,
  store,
  family,
  accountId,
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
    family !== "antigravity" && hostBrowser && !mobile ? "browser" : "code",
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
  const [mode, setMode] = useState<"ask" | "subscription" | "api" | "openai" | "import" | "bedrock" | "vertex">(
    askMode ? "ask" : "subscription",
  );
  const [apiAdded, setApiAdded] = useState<string | null>(null);
  const [apiWarning, setApiWarning] = useState<string | null>(null);
  const [imported, setImported] = useState<string | null>(null);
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
    [store, family, accountId, askProxy, proxy, shareSessions],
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
  const login = state?.logins.find((entry) => entry.id === loginId) ?? null;
  const targetId = accountId ?? login?.accountId;
  const account = targetId ? state?.accounts.find((entry) => entry.id === targetId) : undefined;
  const finished = login ? login.step === "done" || login.step === "failed" || login.step === "canceled" : false;
  const signingIn = mode === "subscription" && proxyDone && !startError && !finished;
  useEffect(() => (signingIn ? store.watchClosely() : undefined), [store, signingIn]);

  const close = useCallback(() => {
    closed.current = true;
    if (loginId && !finished) void store.rpc(cancelLogin, { loginId }).catch(() => undefined);
    onClose();
  }, [loginId, finished, store, onClose]);

  // Claude's flow serves both links at once; ChatGPT and Grok need a fresh flow to switch (Cursor has one link).
  const switchMethod = useCallback(
    (next: LoginMethod) => {
      setMethod(next);
      if (family !== "claude") void begin(next);
    },
    [family, begin],
  );

  const backToMode = useCallback(() => setMode("ask"), []);
  const backRow = (
    <Row start>
      <Button
        theme={theme}
        label="Back"
        tooltip="Choose a different way to connect"
        tooltipAlign="start"
        onPress={backToMode}
      />
    </Row>
  );

  // Back to the proxy step: the sign-in started with the old one stops, and starts again after.
  const changeProxy = useCallback(() => {
    // Cancel a pending older attempt when it responds.
    attempt.current += 1;
    started.current = false;
    if (loginId && !finished) void store.rpc(cancelLogin, { loginId }).catch(() => undefined);
    setLoginId(null);
    setStartError(null);
    setProxyDone(false);
  }, [loginId, finished, store]);

  const azure = family === "codex";
  const title = accountId
    ? "Sign in again"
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
  let body: ReactNode;
  if (mode === "ask") {
    body = (
      <ModeStep
        theme={theme}
        family={family === "antigravity" ? family : azure ? "codex" : "claude"}
        autoSwitch={state?.autoSwitch ?? true}
        paidFallback={state?.paidApiFallback ?? false}
        onSubscription={() => setMode("subscription")}
        onApi={() => setMode("api")}
        onImport={() => setMode("import")}
        onVertex={() => setMode("vertex")}
        onBedrock={() => setMode("bedrock")}
        onOpenAi={() => setMode("openai")}
        onCancel={close}
      />
    );
  } else if (mode === "vertex") {
    body = (
      <>
        {backRow}
        <VertexAccountForm
          family={family === "antigravity" ? family : "claude"}
          theme={theme}
          store={store}
          onDone={onClose}
          onCancel={close}
        />
      </>
    );
  } else if (mode === "import") {
    const added = imported ? state?.accounts.find((entry) => entry.id === imported) : undefined;
    body = imported ? (
      <>
        <Text style={text.heading}>Account added</Text>
        <Text style={text.body}>
          {added ? describeAccount(added) : "The account"} is ready, signed in as it was. New Claude agents
          {multiHost ? ` on ${host.label}` : ""} can use it, and you can move an agent to it from the account button in
          the message box.
        </Text>
        <Row>
          <Button
            theme={theme}
            tone="primary"
            label="Done"
            tooltip="Close this window"
            tooltipAlign="end"
            onPress={onClose}
          />
        </Row>
      </>
    ) : (
      <ImportStep
        theme={theme}
        store={store}
        onDone={setImported}
        onCancel={close}
        onBack={askMode ? backToMode : undefined}
      />
    );
  } else if (mode === "api" || mode === "openai" || mode === "bedrock") {
    const added = apiAdded ? state?.accounts.find((entry) => entry.id === apiAdded) : undefined;
    body = apiAdded ? (
      <>
        <Text style={text.heading}>Account added</Text>
        <Text style={text.body}>
          {added?.label ?? "The account"} is ready. Make it the default, or pick it for an agent from the account button
          in the message box;{" "}
          {added && paidStandIn(added) && state?.paidApiFallback
            ? `Paseo Subscriptions moves agents onto it by itself only when every ${azure ? "ChatGPT" : "Claude"} subscription account is out.`
            : "Paseo Subscriptions never moves agents onto it by itself."}
        </Text>
        {apiWarning ? (
          <Text accessibilityRole="alert" style={text.warning}>
            {apiWarning}
          </Text>
        ) : null}
        <Row>
          <Button
            theme={theme}
            tone="primary"
            label="Done"
            tooltip="Close this window"
            tooltipAlign="end"
            onPress={onClose}
          />
        </Row>
      </>
    ) : mode === "bedrock" ? (
      <>
        {backRow}
        <BedrockAccountForm
          theme={theme}
          store={store}
          paidFallback={state?.paidApiFallback ?? false}
          onDone={(id, warning) => {
            setApiWarning(warning);
            setApiAdded(id);
          }}
          onCancel={close}
        />
      </>
    ) : mode === "openai" ? (
      <>
        {backRow}
        <ApiAccountForm theme={theme} store={store} family="codex" onDone={setApiAdded} onCancel={close} />
      </>
    ) : azure ? (
      <>
        {backRow}
        <AzureAccountForm
          theme={theme}
          store={store}
          paidFallback={state?.paidApiFallback ?? false}
          onDone={(id, warning) => {
            setApiWarning(warning);
            setApiAdded(id);
          }}
          onCancel={close}
        />
      </>
    ) : (
      <>
        {backRow}
        {/* Claude or an Antigravity gateway: Azure and OpenAI keys have their own branches. */}
        <ApiAccountForm theme={theme} store={store} family={family} onDone={setApiAdded} onCancel={close} />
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
        onBack={askMode ? () => setMode("ask") : undefined}
        onContinue={() => setProxyDone(true)}
      />
    );
  } else if (startError) {
    body = (
      <>
        <Text accessibilityRole="alert" style={text.danger}>
          {startError}
        </Text>
        <Row>
          <Button theme={theme} label="Close" tooltip="Close sign-in" tooltipAlign="end" onPress={close} />
          {askProxy ? (
            <Button
              theme={theme}
              label="Change proxy"
              tooltip="Go back and change the proxy for this account"
              tooltipAlign="end"
              onPress={changeProxy}
            />
          ) : null}
          {tryAgain}
        </Row>
      </>
    );
  } else if (!login || login.step === "starting") {
    body = (
      <>
        <Waiting theme={theme} label="Preparing sign-in…" />
        <Row>
          <Button
            theme={theme}
            label="Cancel sign-in"
            tooltip="Close and cancel this sign-in"
            tooltipAlign="end"
            onPress={close}
          />
        </Row>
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
  } else if (login.step === "verifying") {
    body = (
      <>
        <Waiting theme={theme} label="Checking your account…" />
        <Row>
          <Button
            theme={theme}
            label="Cancel sign-in"
            tooltip="Close and cancel this sign-in"
            tooltipAlign="end"
            onPress={close}
          />
        </Row>
      </>
    );
  } else if (login.step === "done") {
    const who = account ? describeAccount(account) : "The account";
    body = (
      <>
        <Text style={text.heading}>Account added</Text>
        {accountId ? (
          <Text style={text.body}>{who}</Text>
        ) : (
          <Text style={text.body}>
            {who} is ready. New {FAMILY_LABEL[family]} agents{multiHost ? ` on ${host.label}` : ""} can use it, and you
            can move an agent to it from the account button in the message box.
          </Text>
        )}
        <Row>
          <Button
            theme={theme}
            tone="primary"
            label="Done"
            tooltip="Close this window"
            tooltipAlign="end"
            onPress={onClose}
          />
        </Row>
      </>
    );
  } else {
    body = (
      <>
        <Text
          accessibilityRole={login.step === "failed" ? "alert" : undefined}
          style={login.step === "failed" ? text.danger : text.muted}
        >
          {login.message ?? (login.step === "canceled" ? "Sign-in was canceled." : "Sign-in failed.")}
        </Text>
        <Row>
          <Button theme={theme} label="Close" tooltip="Close sign-in" tooltipAlign="end" onPress={close} />
          {tryAgain}
        </Row>
      </>
    );
  }

  return (
    <Modal title={title} open onOpenChange={(open) => (open ? undefined : close())}>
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
  const [submitting, setSubmitting] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);

  // Claude: the browser link completes by itself; the code link works from any device. Cursor's one
  // link works from any device too: cursor-agent asks Cursor whether it was used.
  const anywhere = family === "cursor";
  const pasteFlow =
    (family === "claude" || family === "antigravity") && (method === "code" || !login.url) && Boolean(login.codeUrl);
  const link = pasteFlow ? login.codeUrl : (login.url ?? login.codeUrl);
  // Signing in on claude.ai or chatgpt.com leaves that browser signed in as the added account, so
  // the person's own links (chats, artifacts) would open on it. A private window keeps the
  // sign-in apart; copying the link is the step that leads there, so it comes first.
  const privateWindow = family === "claude" || family === "codex";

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
  const submit = useCallback(async () => {
    const value = code.trim();
    if (!value || submitting) return;
    setSubmitting(true);
    setCodeError(null);
    try {
      await store.rpc(submitLoginCode, { loginId: login.id, code: value });
    } catch (error) {
      setCodeError(describe(error));
    } finally {
      setSubmitting(false);
    }
  }, [code, login.id, store, submitting]);
  const inputStyle = useInputStyle(theme);

  const service = family === "codex" ? "ChatGPT" : FAMILY_LABEL[family];
  const canSwitch =
    family !== "antigravity" &&
    browserUsable &&
    !anywhere &&
    (family !== "claude" || (Boolean(login.url) && Boolean(login.codeUrl)));
  return (
    <View style={{ gap: 16 }}>
      <Step theme={theme} number={1} title={`Open the ${service} sign-in page`}>
        <Text style={text.muted}>
          {pasteFlow || login.userCode || anywhere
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
        <Row start>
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
        </Row>
      </Step>

      {login.userCode ? (
        <Step theme={theme} number={2} title="Enter this code on that page">
          <Text selectable style={text.mono}>
            {login.userCode}
          </Text>
          <Row start>
            <Button
              theme={theme}
              icon="Copy"
              label="Copy code"
              tooltip="Copy the code to enter on the sign-in page"
              tooltipAlign="start"
              onPress={() => void copy(login.userCode ?? "", "Code")}
            />
          </Row>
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
          <TextInput
            value={code}
            onChangeText={setCode}
            placeholder="Paste code"
            placeholderTextColor={theme.colors.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!submitting}
            onSubmitEditing={() => void submit()}
            style={inputStyle}
            accessibilityLabel="Sign-in code"
          />
          {codeError ? (
            <Text accessibilityRole="alert" style={text.danger}>
              {codeError}
            </Text>
          ) : null}
          <Row start>
            <Button
              theme={theme}
              tone="primary"
              label="Continue"
              tooltip="Finish signing in with the pasted code"
              tooltipAlign="start"
              busy={submitting}
              disabled={!code.trim()}
              onPress={() => void submit()}
            />
          </Row>
        </Step>
      ) : (
        <Waiting theme={theme} label="Waiting for you to finish signing in…" />
      )}

      {login.message ? <Text style={text.small}>{login.message}</Text> : null}

      {canSwitch ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={method === "code" ? "Use the host browser instead" : "Use a code on another device"}
          onPress={() => onSwitch(method === "code" ? "browser" : "code")}
          style={{ alignSelf: "flex-start", paddingVertical: 10, minHeight: 44 }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 13, lineHeight: 18, fontWeight: "600" }}>
            {method === "code" ? "Use the host browser instead" : "Use a code on another device"}
          </Text>
        </Pressable>
      ) : null}
      {onCancel ? (
        <Row>
          <Button
            theme={theme}
            label="Cancel sign-in"
            tooltip="Close and cancel this sign-in"
            tooltipAlign="end"
            onPress={onCancel}
          />
        </Row>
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

/** "work (work@acme.com) · Max": an account as the finished steps name it. */
function describeAccount(account: AccountView): string {
  return `${account.label}${account.email && account.email !== account.label ? ` (${account.email})` : ""}${
    account.plan ? ` · ${formatPlan(account.plan)}` : ""
  }`;
}

/**
 * How a new account connects. Claude: subscription sign-in, API key or token, an already signed-in
 * folder, or AWS Bedrock. ChatGPT: subscription sign-in or Azure OpenAI key. Antigravity: Google
 * sign-in or gateway API key. Vertex AI for all but ChatGPT.
 */
function ModeStep({
  theme,
  family,
  autoSwitch,
  paidFallback,
  onSubscription,
  onApi,
  onImport,
  onBedrock,
  onVertex,
  onOpenAi,
  onCancel,
}: {
  theme: Theme;
  family: "claude" | "codex" | "antigravity";
  onVertex(): void;
  /** Agents move off an account at its limit by themselves only with automatic switching on. */
  autoSwitch: boolean;
  /** Paid API accounts may take over automatically once all subscriptions are exhausted. */
  paidFallback: boolean;
  onSubscription(): void;
  onApi(): void;
  onImport(): void;
  /** Offered for Claude only. */
  onBedrock(): void;
  /** An OpenAI API key; offered for ChatGPT only. */
  onOpenAi(): void;
  onCancel(): void;
}) {
  const text = useText(theme);
  const claude = family === "claude";
  return (
    <View style={{ gap: 12 }}>
      <Text style={text.strong}>How does this account connect?</Text>
      {family === "antigravity" ? (
        <Choice
          theme={theme}
          title="Google sign-in"
          detail="Use your Antigravity subscription and track quota."
          onPress={onSubscription}
        />
      ) : (
        <>
          <Choice
            theme={theme}
            title={claude ? "Claude subscription" : "ChatGPT subscription"}
            detail={`Sign in with a ${claude ? "Claude Pro or Max" : "ChatGPT Plus, Pro, Team or Business"} account. Usage limits are tracked${
              autoSwitch
                ? " and agents move between accounts automatically."
                : "; turn on automatic switching to have agents move between accounts by themselves."
            }`}
            onPress={onSubscription}
          />
          {claude ? (
            <>
              <Choice
                theme={theme}
                title="API key or token"
                detail={`An Anthropic API key, or a key for another endpoint via its base URL. Billed per use; ${
                  paidFallback
                    ? "one on Anthropic's own API is used by itself only when every Claude subscription account is out, or when you choose it; one for another endpoint only when you choose it."
                    : "used only when you choose it."
                }`}
                onPress={onApi}
              />
              <Choice
                theme={theme}
                title="A folder that's signed in already"
                detail="A Claude Code folder (its CLAUDE_CONFIG_DIR) signed in with a subscription: one you set up yourself, or one kept when you removed its account here. No sign-in; it stays where it is."
                onPress={onImport}
              />
              <Choice
                theme={theme}
                title="AWS Bedrock"
                detail={`Claude Code on Amazon Bedrock in your AWS account, with the host's own AWS credentials, a profile or an access key. Billed per token; ${
                  paidFallback
                    ? "used by itself only when every Claude subscription account is out, or when you choose it."
                    : "used only when you choose it."
                }`}
                onPress={onBedrock}
              />
            </>
          ) : (
            <>
              <Choice
                theme={theme}
                title="OpenAI API key"
                detail={`Codex on OpenAI's API with your API key. Billed per use; ${
                  paidFallback
                    ? "used by itself only when every ChatGPT subscription account is out, or when you choose it."
                    : "used only when you choose it."
                }`}
                onPress={onOpenAi}
              />
              <Choice
                theme={theme}
                title="Azure OpenAI (API key)"
                detail={`Codex on your Azure OpenAI resource, with its endpoint and key. Billed per token; ${
                  paidFallback
                    ? "used by itself only when every ChatGPT subscription account is out, or when you choose it."
                    : "used only when you choose it."
                }`}
                onPress={onApi}
              />
            </>
          )}
        </>
      )}
      {family === "antigravity" ? (
        <Choice
          theme={theme}
          title="Gateway API key"
          detail="A Gemini-compatible gateway's URL and key."
          onPress={onApi}
        />
      ) : null}
      {family !== "codex" ? (
        <Choice
          theme={theme}
          title="Vertex AI"
          detail="Use a Google Cloud service account. Billed per use when selected."
          onPress={onVertex}
        />
      ) : null}
      <Row>
        <Button theme={theme} label="Cancel" tooltip={CANCEL_TIP} tooltipAlign="end" onPress={onCancel} />
      </Row>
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
        minHeight: 44,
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
  onBack?: () => void;
}) {
  const text = useText(theme);
  const inputStyle = useInputStyle(theme);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const add = useCallback(async () => {
    if (!path.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await store.rpc(importAccount, { path: path.trim() });
      await store.refresh();
      onDone(result.accountId);
    } catch (failure) {
      setError(describe(failure));
    } finally {
      setBusy(false);
    }
  }, [path, store, onDone, busy]);
  return (
    <View style={{ gap: 12 }}>
      <Text style={text.strong}>Folder on this host</Text>
      <Text style={text.muted}>
        The folder Claude Code was started with as CLAUDE_CONFIG_DIR, written the same way: its sign-in is saved under
        that exact path. Paseo Subscriptions checks who it's signed in as, and adds it unless that account is here
        already.
      </Text>
      <TextInput
        value={path}
        onChangeText={setPath}
        maxLength={1024}
        placeholder="~/.claude-config/claude-work"
        placeholderTextColor={theme.colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!busy}
        autoFocus
        onSubmitEditing={() => void add()}
        style={inputStyle}
        accessibilityLabel="Folder to add"
      />
      <Text style={text.small}>
        A full path; ~ is your home folder. Its files are kept as they are; Paseo Subscriptions only adds what it shares
        with your other accounts. Removing the account here later only takes it out of Paseo Subscriptions again.
      </Text>
      <ErrorText theme={theme} error={error} />
      <Row>
        {onBack ? (
          <Button
            theme={theme}
            label="Back"
            tooltip="Choose a different way to connect"
            tooltipAlign="end"
            onPress={onBack}
          />
        ) : null}
        <Button theme={theme} label="Cancel" tooltip={CANCEL_TIP} tooltipAlign="end" onPress={onCancel} />
        <Button
          theme={theme}
          tone="primary"
          label="Add account"
          tooltip="Check the folder's sign-in and add it"
          tooltipAlign="end"
          busy={busy}
          disabled={!path.trim()}
          onPress={() => void add()}
        />
      </Row>
    </View>
  );
}

/** A new Claude account's optional proxy, and whether it uses the default sessions folder, asked before its sign-in starts. */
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
  onBack?: () => void;
  onContinue(): void;
}) {
  const text = useText(theme);
  const inputStyle = useInputStyle(theme);
  return (
    <>
      <Text style={text.strong}>Proxy for this account (optional)</Text>
      <TextInput
        value={proxy}
        onChangeText={onChange}
        autoFocus
        maxLength={2048}
        placeholder="http://host:port"
        placeholderTextColor={theme.colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
        onSubmitEditing={onContinue}
        style={inputStyle}
        accessibilityLabel="Proxy URL"
      />
      <Text style={text.small}>
        http:// or https://, with user:password@ if the proxy needs it. The CLI signs in through it, and the account's
        agents use it too. Leave it empty to use the network the daemon has; you can set one later from the account's
        card.
      </Text>
      <SessionsSwitch value={shareSessions} onValueChange={onShareSessions} />
      <Row>
        {onBack ? (
          <Button
            theme={theme}
            label="Back"
            tooltip="Choose a different way to connect"
            tooltipAlign="end"
            onPress={onBack}
          />
        ) : null}
        <Button theme={theme} label="Cancel" tooltip={CANCEL_TIP} tooltipAlign="end" onPress={onCancel} />
        <Button
          theme={theme}
          tone="primary"
          label={proxy.trim() ? "Continue" : "Continue without a proxy"}
          tooltip="Start signing in"
          tooltipAlign="end"
          onPress={onContinue}
        />
      </Row>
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

function Row({ children, start }: { children: ReactNode; start?: boolean }) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: start ? "flex-start" : "flex-end" }}>
      {children}
    </View>
  );
}
