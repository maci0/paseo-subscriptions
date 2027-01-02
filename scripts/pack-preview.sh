#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .scratch
stage=$(mktemp -d .scratch/accounts-build-XXXXXXXX)
bun pm pack --filename "$stage/source.tgz" --quiet
tar -xzf "$stage/source.tgz" -C "$stage"
bun -e '
  const root = process.argv[1];
  const mode = root + "/shared/mode.ts";
  const src = await Bun.file(mode).text();
  if (!src.includes("export const sideBySide = false;")) throw Error("Unexpected Accounts mode");
  await Bun.write(mode, src.replace("sideBySide = false", "sideBySide = true"));
  const path = root + "/paseo-plugin.json";
  const manifest = await Bun.file(path).json();
  manifest.name = "Accounts (preview)";
  manifest.description = "Manage separate accounts while Subscriptions continues routing agents.";
  delete manifest.managerActions;
  await Bun.write(path, JSON.stringify(manifest, null, 2) + "\n");
' "$stage/package"
tar -czf "$stage/accounts-preview.tgz" -C "$stage" package
echo "$stage"
