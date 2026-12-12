import { SidebarRow } from "@getpaseo/plugin/client/ui";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { AccountsSurface } from "./client/accounts/accounts-surface";
import { contributeCommands } from "./client/commands";
import { contributeComposerItem } from "./client/composer/composer-item";
import { contributePills } from "./client/composer/pills";
import { PreferencesScreen } from "./client/settings/settings-screen";
import { createZeroSubStore } from "./client/store";
import { SwitchRowView } from "./client/switch-row";
import { SWITCH_ROW_KIND, SWITCH_ROW_VERSION, SwitchRowSchema } from "./shared/timeline";

export default function contribute(client: PluginClientContext) {
  const store = createZeroSubStore(client);
  store.start();

  client.addScreen({ id: "accounts", title: "Paseo Subscriptions", Component: (props) => <AccountsSurface {...props} store={store} /> });
  client.addSidebarHeaderItem({
    id: "accounts", title: "Paseo Subscriptions",
    Component: ({ currentScreen, openScreen }) => (
      <SidebarRow icon="Users" active={currentScreen?.screenId === "accounts"} onPress={() => openScreen({ screenId: "accounts" })} />
    ),
  });
  client.addSettingsScreen({
    id: "preferences",
    title: "Paseo Subscriptions preferences",
    icon: "SlidersHorizontal",
    Component: (props) => (
      <PreferencesScreen {...props} onOpenAccounts={() => client.openScreen({ screenId: "accounts" })} />
    ),
  });
  client.addTimelineRenderer({
    kind: SWITCH_ROW_KIND,
    version: SWITCH_ROW_VERSION,
    schema: SwitchRowSchema,
    Component: SwitchRowView,
  });

  const stopCommands = contributeCommands(client, store);
  const control = contributeComposerItem(client, store);
  const stopPills = contributePills(client, store, control.added);

  return () => {
    stopPills();
    control.stop();
    stopCommands();
    store.stop();
  };
}
