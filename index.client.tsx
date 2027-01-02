import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { AccountsSurface } from "./client/accounts/accounts-surface";
import { contributeCommands } from "./client/commands";
import { contributeComposerItem } from "./client/composer/composer-item";
import { contributePills } from "./client/composer/pills";
import { PreferencesScreen } from "./client/settings/settings-screen";
import { createZeroSubStore } from "./client/store";
import { SwitchRowView } from "./client/switch-row";
import { sideBySide } from "./shared/mode";
import { SWITCH_ROW_KIND, SWITCH_ROW_VERSION, SwitchRowSchema } from "./shared/timeline";

function AccountsSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Users"
      active={currentScreen?.screenId === "accounts"}
      onPress={() => openScreen({ screenId: "accounts" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const store = createZeroSubStore(client);
  store.start();

  client.addScreen({
    id: "accounts",
    title: sideBySide ? "Accounts (preview)" : "Accounts",
    // biome-ignore lint/correctness/noComponentHookFactories: Registration binds the store once per plugin activation.
    Component: (props) => <AccountsSurface {...props} store={store} />,
  });
  client.addSidebarHeaderItem({
    id: "accounts",
    title: sideBySide ? "Accounts (preview)" : "Accounts",
    Component: AccountsSidebarItem,
  });
  client.addSettingsScreen({
    id: "preferences",
    title: "Accounts preferences",
    icon: "SlidersHorizontal",
    // biome-ignore lint/correctness/noComponentHookFactories: Registration binds the client once per plugin activation.
    Component: (props) => (
      <PreferencesScreen {...props} store={store} onOpenAccounts={() => client.openScreen({ screenId: "accounts" })} />
    ),
  });
  if (sideBySide) return () => store.stop();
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
