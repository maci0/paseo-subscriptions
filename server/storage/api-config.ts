import type { ApiKeyKind, TrafficSwitches } from "../../shared/model";

/** What an API account is stored with. Pi's take the key and base URL only. */
export interface ApiConfig extends TrafficSwitches {
  keyKind: ApiKeyKind;
  /** `null` keeps the current key. */
  key: string | null;
  /** `null` for Anthropic's API. */
  baseUrl: string | null;
}
