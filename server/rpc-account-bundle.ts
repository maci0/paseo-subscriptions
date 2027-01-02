import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { IdSchema } from "../shared/model";
import { AccountBundleSchema } from "./storage/account-bundle";

export const exportBundle = {
  ...defineRpc({
    name: "subscriptions.accounts.bundle.export",
    input: z.strictObject({ accountId: IdSchema }),
    output: AccountBundleSchema,
  }),
  permissions: "daemon.manage" as const,
};

export const importBundle = {
  ...defineRpc({
    name: "subscriptions.accounts.bundle.import",
    input: z.strictObject({ bundle: AccountBundleSchema, overwrite: z.boolean().optional() }),
    output: z.object({ accountId: IdSchema }),
  }),
  permissions: "daemon.manage" as const,
};
