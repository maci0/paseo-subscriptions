import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useMemo } from "react";
import { Text, View } from "react-native";
import { apiUsageLines } from "../../shared/format";
import type { AccountView, ApiPrice } from "../../shared/model";
import { nfc } from "../../shared/text";
import { RADIUS, useText } from "../ui";

type Theme = PluginSurfaceProps["theme"];

export function useInputStyle(theme: Theme) {
  return useMemo(
    () => ({
      color: theme.colors.foreground,
      backgroundColor: theme.colors.surface2,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: RADIUS.control,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 14,
    }),
    [theme],
  );
}

export function Field({ theme, title, children }: { theme: Theme; title: string; children: ReactNode }) {
  const text = useText(theme);
  return (
    <View style={{ gap: 6 }}>
      <Text style={text.strong}>{title}</Text>
      {children}
    </View>
  );
}

interface TextInputProps {
  value: string;
  onChangeText(value: string): void;
  placeholder: string;
  label: string;
  /** Match the RPC length limit to prevent rejected input. */
  maxLength: number;
  secure?: boolean;
  autoFocus?: boolean;
  flex?: number;
  /** Announced with the field (WCAG 3.3.2, 4.1.3); e.g. a format or an error to fix. */
  hint?: string;
  invalid?: boolean;
  /** Numeric keypad on touch devices; the value is still validated as typed. */
  numeric?: boolean;
}

export function useTextInput(theme: Theme) {
  const inputStyle = useInputStyle(theme);
  return useMemo(
    () => (props: TextInputProps) => (
      <TextInput
        value={props.value}
        onChangeText={props.onChangeText}
        maxLength={props.maxLength}
        placeholder={props.placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType={props.numeric ? "numbers-and-punctuation" : undefined}
        autoFocus={props.autoFocus}
        secureTextEntry={props.secure}
        style={props.flex ? [inputStyle, { flex: props.flex, minWidth: 0 }] : inputStyle}
        accessibilityLabel={props.label}
        accessibilityHint={props.hint}
        aria-invalid={props.invalid ? true : undefined}
      />
    ),
    [inputStyle, theme],
  );
}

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

/** Whether typed price rows differ from the saved prices, for enabling Save only on a real change. */
export function priceRowsChanged(
  rows: readonly PriceRow[],
  saved: Readonly<Record<string, ApiPrice>>,
  bedrock = false,
): boolean {
  const parsed = fromPriceRows(rows, bedrock);
  if (typeof parsed === "string") return true;
  const savedKeys = Object.keys(saved);
  if (savedKeys.length !== Object.keys(parsed).length) return true;
  return savedKeys.some((model) => JSON.stringify(parsed[model]) !== JSON.stringify(saved[model]));
}

/** `String(1e-7)` is "1e-7", which `parsePrice` now refuses; show tiny rates in plain decimal. */
const showPrice = (value: number | null) => {
  if (value === null) return "";
  const text = String(value);
  if (!text.includes("e") && !text.includes("E")) return text;
  return value.toFixed(20).replace(/0+$/, "").replace(/\.$/, ".0");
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

export function fromPriceRows(rows: readonly PriceRow[], bedrock = false): Record<string, ApiPrice> | string {
  return fromRows(rows, bedrock);
}

function fromRows(rows: readonly PriceRow[], bedrock: boolean): Record<string, ApiPrice> | string {
  const prices: Record<string, ApiPrice> = {};
  for (const row of rows) {
    const model = nfc(row.model.trim());
    if (!model || model === "__proto__") continue;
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
