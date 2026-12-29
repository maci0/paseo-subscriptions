import { beforeEach, describe, expect, it, vi } from "vitest";
import { type Preferences, preferences } from "../../shared/preferences";
import { required } from "../../shared/required.test-support";

// The row components are React Native views that don't load here; pass their props straight through
// so the test can assert on labels, hints, disabled flags and options.
vi.mock("react-native", () => ({ View: "View" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  SettingsCard: "SettingsCard",
  SettingsAction: (props: Record<string, unknown>) => props,
  SettingsRow: (props: Record<string, unknown>) => props,
  SettingsSelect: (props: Record<string, unknown>) => props,
}));

const CATALOG = [
  {
    id: "opencode/glm-5p3-flash",
    label: "GLM 5.3 Flash",
    isDefault: true,
    thinkingOptions: [{ id: "high", label: "High" }],
  },
  { id: "opencode/other", label: "Other" },
];
let catalog: Array<Record<string, unknown>> = CATALOG;
let catalogError: string | undefined;
const newPaseo = () => ({
  providers: { listModels: async () => (catalogError ? { error: catalogError } : { models: catalog }) },
});
let paseo = newPaseo();
vi.mock("@getpaseo/plugin/client", () => ({ usePaseo: () => paseo }));

// Drive hooks manually across direct component calls, retaining state and running effects immediately.
let state: unknown[];
let cursor: number;
vi.mock("react", () => ({
  useState: (initial: unknown) => {
    const slot = cursor++;
    return [
      state[slot] ?? initial,
      (next: unknown) => {
        state[slot] = next;
      },
    ];
  },
  useEffect: (effect: () => unknown) => {
    effect();
  },
}));

const { ForkDestinationRows, ModelFallback, OpenCodeForkRows } = await import("./fork-settings");

const values = (overrides: Partial<Preferences> = {}): Preferences => ({
  ...preferences.schema.parse({}),
  ...overrides,
});

interface Row {
  props: {
    label: string;
    hint?: string;
    error?: string | null;
    disabled?: boolean;
    value?: string;
    options?: Array<{ label: string; value: string }>;
    onValueChange?: (value: string) => void;
    onPress?: () => void;
  };
}

/** The rows a render returns, out of the cards that hold them. */
const rowsOf = (element: unknown): Row[] => {
  const { type, props } = element as { type: unknown; props: { children?: unknown } };
  if (type !== "SettingsCard" && type !== "View") return [element as Row];
  return [props.children].flat(Infinity).filter(Boolean).flatMap(rowsOf);
};

/** Render loading, await the catalog, then rerender and report rows. */
const render = async (overrides: Partial<Preferences> = {}) => {
  const saved: Array<Partial<Preferences>> = [];
  const draw = () => {
    cursor = 0;
    return OpenCodeForkRows({ values: values(overrides), saving: false, onSave: (patch) => saved.push(patch) });
  };
  draw();
  for (let round = 0; round < 5; round += 1) await Promise.resolve();
  const rows = rowsOf(draw());
  const destination = ForkDestinationRows({
    values: values(overrides),
    saving: false,
    onSave: () => undefined,
  }) as unknown as Row;
  const all = [destination, ...rows];
  return { byLabel: (label: string) => required(all.find((row) => row.props.label === label)), saved };
};

beforeEach(() => {
  catalog = CATALOG;
  catalogError = undefined;
  paseo = newPaseo();
  state = [];
  cursor = 0;
});

describe("Paseo thinking catalog", () => {
  it("lists Model default once and normalizes a saved Default", async () => {
    const withDefault = {
      id: "opencode/glm-5p3-flash",
      label: "GLM 5.3 Flash",
      isDefault: true,
      thinkingOptions: [
        { id: "default", label: "Default", isDefault: true },
        { id: "high", label: "High" },
      ],
    };
    catalog = [withDefault, { ...withDefault, id: "opencode/kimi-k3", label: "Kimi K3", isDefault: false }];
    const view = await render({ forkOpenCodeThinking: "default" });
    const thinking = view.byLabel("OpenCode thinking");
    expect(thinking.props.options).toEqual([
      { label: "Model default", value: "" },
      { label: "High", value: "high" },
    ]);
    expect(thinking.props.value).toBe("");
    // Another model that also lists Default: the saved value becomes Model default rather than staying.
    required(view.byLabel("OpenCode model").props.onValueChange)("opencode/kimi-k3");
    expect(view.saved).toEqual([{ forkOpenCodeModel: "opencode/kimi-k3", forkOpenCodeThinking: "" }]);
  });
});

describe("OpenCodeForkRows and ForkDestinationRows", () => {
  it("renders only the destination select, no model or thinking rows, from ForkDestinationRows", () => {
    const row = ForkDestinationRows({ values: values(), saving: false, onSave: () => undefined }) as unknown as Row;
    expect(row.props.label).toBe("Fork Claude chats to");
  });

  it("shows the read error, not an empty catalog, when listModels reports one", async () => {
    catalogError = "daemon unreachable";
    const { byLabel } = await render();
    expect(byLabel("OpenCode model").props.error).toBe("Couldn't load models: daemon unreachable");
  });

  it("keeps a file error's path on the host out of the message", async () => {
    catalogError = "ENOENT: no such file or directory, open '/usr/lib/opencode/state.mjs'";
    const { byLabel } = await render();
    expect(byLabel("OpenCode model").props.error).toBe("Couldn't load models. Check the provider in Paseo's settings.");
  });

  it("shows the model and thinking rows next to a disabled destination under factory defaults", async () => {
    // Factory defaults: destination codex, both automation flags off, no saved model. The model and
    // thinking rows still show, because a manual Continue on OpenCode uses them.
    const { byLabel } = await render();
    const destination = byLabel("Fork Claude chats to");
    const model = byLabel("OpenCode model");
    expect(destination.props.disabled).toBe(true);
    expect(model.props.disabled).toBe(false);
    expect(model.props.hint).toBe("For “Continue on OpenCode” in the account menu and for automatic forks.");
    expect(model.props.options).toContainEqual({ label: "Host default", value: "" });
    // The host marks a default, so its thinking options are listed and pickable.
    const thinking = byLabel("OpenCode thinking");
    expect(thinking.props.disabled).toBe(false);
    expect(thinking.props.options).toEqual([
      { label: "Model default", value: "" },
      { label: "High", value: "high" },
    ]);
    expect(thinking.props.hint).toContain("GLM 5.3 Flash");
  });

  it("drops Host default and disables thinking when the host marks no default", async () => {
    catalog = CATALOG.filter((entry) => !("isDefault" in entry));
    const { byLabel } = await render();
    const model = byLabel("OpenCode model");
    expect(required(model.props.options).map((option) => option.label)).not.toContain("Host default");
    expect(model.props.hint).toBe("This host marks no OpenCode default; pick a model.");
    const thinking = byLabel("OpenCode thinking");
    expect(thinking.props.disabled).toBe(true);
    expect(thinking.props.options).toEqual([{ label: "Model default", value: "" }]);
    expect(thinking.props.hint).toBe("Pick a model above to choose its thinking option.");
  });

  it("lists no thinking options while the catalog is loading", async () => {
    catalog = CATALOG;
    const rows = rowsOf(OpenCodeForkRows({ values: values(), saving: false, onSave: () => undefined }));
    expect(rows.find((row) => row.props.label === "OpenCode model")?.props.hint).toBe("Loading models…");
    expect(rows.every((row) => row.props.options === undefined || row.props.label !== "OpenCode thinking")).toBe(true);
  });

  it("hides the old host's models while the new host's catalog is loading", async () => {
    expect((await render()).byLabel("OpenCode model").props.options).toContainEqual({
      value: "opencode/other",
      label: "Other",
    });
    paseo = newPaseo();
    catalog = [{ id: "opencode/new", label: "New host model" }];
    cursor = 0;
    const rows = rowsOf(OpenCodeForkRows({ values: values(), saving: false, onSave: () => undefined }));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.props.hint).toBe("Loading models…");
    expect((await render()).byLabel("OpenCode model").props.options).toEqual([
      { value: "opencode/new", label: "New host model" },
    ]);
  });

  it("says in red that the saved model left the catalog", async () => {
    catalog = CATALOG.filter((entry) => !("isDefault" in entry));
    const { byLabel } = await render({ forkOpenCodeModel: "opencode/gone" });
    expect(byLabel("OpenCode model").props.error).toBe("That model is no longer in this host's catalog; pick another.");
  });

  it("enables the destination only with both automation switches on, the model row regardless", async () => {
    const both = await render({ forkOtherProvider: true, autoSwitch: true });
    expect(both.byLabel("Fork Claude chats to").props.disabled).toBe(false);
    expect(both.byLabel("OpenCode model").props.disabled).toBe(false);
    const destination = await render({ forkOtherProvider: true, autoSwitch: false });
    expect(destination.byLabel("Fork Claude chats to").props.disabled).toBe(true);
    expect(destination.byLabel("OpenCode model").props.disabled).toBe(false);
  });

  it("saves a picked model and clears a thinking option the model drops", async () => {
    const view = await render({ forkOtherProvider: true, autoSwitch: true });
    required(view.byLabel("OpenCode model").props.onValueChange)("opencode/glm-5p3-flash");
    expect(view.saved).toEqual([{ forkOpenCodeModel: "opencode/glm-5p3-flash", forkOpenCodeThinking: "" }]);

    const picked = await render({ forkOpenCodeModel: "opencode/glm-5p3-flash", forkOpenCodeThinking: "high" });
    expect(picked.byLabel("OpenCode thinking").props.options).toEqual([
      { label: "Model default", value: "" },
      { label: "High", value: "high" },
    ]);
    required(picked.byLabel("OpenCode thinking").props.onValueChange)("high");
    expect(picked.saved).toEqual([{ forkOpenCodeThinking: "high" }]);
    // The freshly picked model offers no thinking options, so the saved one can't stand.
    required(picked.byLabel("OpenCode model").props.onValueChange)("opencode/other");
    expect(picked.saved.at(-1)).toEqual({ forkOpenCodeModel: "opencode/other", forkOpenCodeThinking: "" });
    // Back to Host default: the host's marked default offers "high", so it stands.
    required(picked.byLabel("OpenCode model").props.onValueChange)("");
    expect(picked.saved.at(-1)).toEqual({ forkOpenCodeModel: "" });
  });
});

describe("ModelFallback", () => {
  const rule = { provider: "claude", from: "old", to: "backup" } as const;
  const second = { provider: "codex", from: "gpt-5", to: "gpt-5-mini" } as const;
  const backup = { id: "backup", label: "Backup" };

  it("keeps saved backups visible during edits and removes one rule at a time", () => {
    const save = vi.fn();
    const draw = () => {
      cursor = 0;
      return rowsOf(ModelFallback({ rules: [rule, second], save, saving: false }));
    };
    required(draw().find((row) => row.props.label === "Backup provider")?.props.onValueChange)("codex");
    const rows = draw();
    const savedRows = rows.filter((row) => row.props.label === "Saved backup");
    expect(savedRows.map((row) => row.props.hint)).toEqual([
      "Claude · old\u00a0→ backup",
      "ChatGPT · gpt-5\u00a0→ gpt-5-mini",
    ]);
    expect(save).not.toHaveBeenCalled();
    required(savedRows[0]?.props.onPress)();
    expect(save).toHaveBeenCalledWith([second]);
  });

  const renderPair = async (rules: readonly (typeof rule | typeof second)[] = [rule]) => {
    const save = vi.fn();
    const pair = rowsOf(ModelFallback({ rules, save, saving: false })).at(-1) as Row & {
      type(props: Row["props"]): unknown;
    };
    const draw = () => {
      cursor = 1;
      return rowsOf(pair.type(pair.props));
    };
    draw();
    await Promise.resolve();
    return { draw, save };
  };

  it("shows a saved unavailable model and appends a new valid pair", async () => {
    catalog = [{ id: "new", label: "New" }, backup];
    const { draw, save } = await renderPair();
    const requested = required(draw()[0]);
    expect(requested.props.options).toContainEqual({ value: "old", label: "old (unavailable)" });
    expect(required(draw().at(-1)).props.disabled).toBe(true);
    required(requested.props.onValueChange)("new");
    const action = required(draw().at(-1));
    expect(action.props.disabled).toBe(false);
    required(action.props.onPress)();
    expect(save).toHaveBeenCalledWith([rule, { ...rule, from: "new" }]);
  });

  it.each([
    ["offline", [], undefined, "Couldn't load models: offline"],
    [undefined, [{ id: "default", label: "Default" }], "This provider has no selectable models.", null],
    [undefined, [backup], "A backup requires two selectable models. Choose another provider.", null],
  ] as const)("shows the catalog status for %s", async (readError, models, hint, error) => {
    catalogError = readError;
    catalog = [...models];
    const { draw } = await renderPair();
    expect(draw()[0]?.props).toEqual({ label: "Models", hint, error });
  });
});
