import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { type Dispatch, type SetStateAction, useRef } from "react";
import { Text, View } from "react-native";
import { apiUsageLines } from "../../shared/format";
import type { AccountView, ApiPrice } from "../../shared/model";
import { nfc } from "../../shared/text";
import { Button, IconButton, ROW, useText } from "../ui";
import { Field, useTextInput } from "./form";

type Theme = PluginSurfaceProps["theme"];

/** Monthly tokens and estimated cost replace subscription usage bars. */
export function ApiUsage({
  theme,
  account,
  paidFallback,
  familyLabel,
}: {
  theme: Theme;
  account: AccountView;
  paidFallback: boolean;
  familyLabel: string;
}) {
  const text = useText(theme);
  const priced = account.azure ?? account.bedrock;
  if (!priced) return null;
  const { tokens, cost, note } = apiUsageLines(priced);
  return (
    <View style={{ gap: 4 }}>
      <Text style={text.small}>{tokens}</Text>
      <Text style={text.small}>{cost}</Text>
      {note ? <Text style={text.small}>{note}</Text> : null}
      <Text style={text.small}>
        {paidFallback
          ? `Billed per token · used by itself only when every ${familyLabel} subscription account is out, or when picked`
          : "Billed per token · used only as the default or when picked for an agent"}
      </Text>
    </View>
  );
}

export interface PriceRow {
  id: number;
  model: string;
  input: string;
  cachedInput: string;
  output: string;
}

export interface BedrockPriceRow extends PriceRow {
  cacheWrite: string;
}

/** Per-model price editor; Bedrock adds a cache-write column and names cached input "Cache read". */
export function PriceFields<Row extends PriceRow>({
  theme,
  note,
  rows,
  setRows,
  used,
  saving,
  bedrock = false,
}: {
  theme: Theme;
  note: string;
  rows: Row[];
  setRows: Dispatch<SetStateAction<Row[]>>;
  /** Models seen in usage; "Add model" prefills the first one without a row. */
  used: readonly string[];
  saving: boolean;
  bedrock?: boolean;
}) {
  const text = useText(theme);
  const input = useTextInput(theme, !saving);
  const nextRowId = useRef(rows.length);
  const cell = (row: Row, field: Exclude<keyof BedrockPriceRow, "id">, placeholder: string, flex: number) => (
    <View style={{ flex, minWidth: 76 * flex, gap: 3 }}>
      <Text style={text.small}>{placeholder}</Text>
      {input({
        value: (row as unknown as BedrockPriceRow)[field],
        onChangeText: (value) =>
          setRows((all) => all.map((current) => (current.id === row.id ? { ...current, [field]: value } : current))),
        placeholder,
        label: field === "model" ? "Model" : `${placeholder} price of ${row.model || "this model"}`,
        maxLength: field === "model" ? 200 : 12,
        numeric: field !== "model",
      })}
    </View>
  );
  return (
    <Field theme={theme} title="Prices (optional, USD per 1M tokens)">
      <Text style={text.small}>{note}</Text>
      {rows.map((row) => (
        <View key={row.id} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "flex-end", gap: 6 }}>
          {cell(row, "model", "Model", 2)}
          {cell(row, "input", "Input", 1)}
          {cell(row, "cachedInput", bedrock ? "Cache read" : "Cached", 1)}
          {bedrock ? cell(row, "cacheWrite", "Cache write", 1) : null}
          {cell(row, "output", "Output", 1)}
          <View style={{ paddingBottom: 4 }}>
            <IconButton
              theme={theme}
              icon="Trash2"
              label={row.model ? `Remove prices for ${row.model}` : "Remove price"}
              tooltip="Remove this model's prices"
              disabled={saving}
              onPress={() => setRows((all) => all.filter((current) => current.id !== row.id))}
            />
          </View>
        </View>
      ))}
      <View style={ROW}>
        <Button
          theme={theme}
          size="small"
          icon="Plus"
          label="Add model"
          tooltip="Add prices for another model"
          disabled={saving}
          tooltipAlign="start"
          onPress={() => {
            const id = nextRowId.current++;
            setRows((all) => [
              ...all,
              {
                id,
                model: used.find((model) => !all.some((row) => row.model === model)) ?? "",
                input: "",
                cachedInput: "",
                ...(bedrock ? { cacheWrite: "" } : {}),
                output: "",
              } as Row,
            ]);
          }}
        />
      </View>
    </Field>
  );
}

/**
 * What the rows change in the prices saved by now, `saved`, since the form opened on `opened`:
 * undefined for nothing, or what to fix.
 */
export function editedPrices(
  rows: readonly PriceRow[],
  opened: Readonly<Record<string, ApiPrice>> = {},
  saved: Readonly<Record<string, ApiPrice>> = {},
  bedrock = false,
): Record<string, ApiPrice> | string | undefined {
  const typed = fromPriceRows(rows, bedrock);
  if (typeof typed === "string") return typed;
  const prices = { ...saved };
  let changed = false;
  for (const model of Object.keys({ ...opened, ...typed })) {
    const price = Object.hasOwn(typed, model) ? typed[model] : undefined;
    if (JSON.stringify(price) === JSON.stringify(opened[model])) continue;
    changed = true;
    if (price) prices[model] = price;
    else delete prices[model];
  }
  return changed ? prices : undefined;
}

/** Expand scientific notation without rounding saved rates. */
const showPrice = (value: number | null) => {
  if (value === null) return "";
  return String(value).replace(
    /^(\d)(?:\.(\d+))?e-(\d+)$/,
    (_, whole, fraction, exponent) => `0.${"0".repeat(Number(exponent) - 1)}${whole}${fraction ?? ""}`,
  );
};

export function toPriceRows(prices: Readonly<Record<string, ApiPrice>>): PriceRow[] {
  return Object.entries(prices).map(([model, price], id) => ({
    id,
    model,
    input: showPrice(price.input),
    cachedInput: showPrice(price.cachedInput),
    output: showPrice(price.output),
  }));
}

export function toBedrockPriceRows(prices: Readonly<Record<string, ApiPrice>>): BedrockPriceRow[] {
  return toPriceRows(prices).map((row) => ({ ...row, cacheWrite: showPrice(prices[row.model]?.cacheWrite ?? null) }));
}

/** Plain decimal only: `Number` would read "0x10" as 16 and "1e9" as a billion. Rates are capped
 * at the server schema's max (1e9) so an oversized rate is refused here, not by the RPC. */
const PRICE_MAX = 1e9;
function parsePrice(value: string): number | null | undefined {
  const text = value.trim();
  if (!text) return null;
  if (!/^\d+(?:\.\d+)?$/.test(text) && !/^\.\d+$/.test(text)) return undefined;
  const number = Number(text);
  return Number.isFinite(number) && number <= PRICE_MAX ? number : undefined;
}

/** Prices by model, or what to fix. A row with neither a model nor a price is left out; one with only a model is kept. */
export function fromPriceRows(rows: readonly PriceRow[], bedrock = false): Record<string, ApiPrice> | string {
  const prices: Record<string, ApiPrice> = {};
  for (const row of rows) {
    const model = nfc(row.model.trim());
    if (!model) {
      const { id: _, ...typed } = row;
      if (Object.values(typed).some((value) => value.trim())) return "Name the model each price is for.";
      continue;
    }
    if (model === "__proto__") continue;
    if (Object.hasOwn(prices, model)) return `${model} has two rows of prices. Keep one.`;
    const input = parsePrice(row.input);
    const cachedInput = parsePrice(row.cachedInput);
    const cacheWrite = bedrock ? parsePrice((row as BedrockPriceRow).cacheWrite) : null;
    const output = parsePrice(row.output);
    if (input === undefined || cachedInput === undefined || cacheWrite === undefined || output === undefined)
      return `Prices for ${model} must be numbers (USD per 1M tokens).`;
    prices[model] = { input, cachedInput, cacheWrite, output };
  }
  return prices;
}
