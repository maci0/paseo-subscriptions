import { lstatSync } from "node:fs";
import { join } from "node:path";

export const previousIds = ["paseo-subscriptions", "subscriptions"];
export const migrationMarker = ".accounts-v2-migration";

export function assertAccountsMigrated(home: string): void {
  const pending = [
    join(home, migrationMarker),
    ...previousIds.flatMap((id) => [join(home, id, "data"), join(home, "plugin-settings", id, "preferences.json")]),
  ];
  if (pending.some((path) => lstatSync(path, { throwIfNoEntry: false })))
    throw new Error("Disable v2 and run bun run migrate --from-v2 before starting Accounts. See docs/migration.md.");
}
