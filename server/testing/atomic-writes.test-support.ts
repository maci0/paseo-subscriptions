import { vi } from "vitest";

// Covers atomic writes and restarts; durability is left to the registry tests.
vi.mock(import("../storage/json-file"), async (load) => {
  const actual = await load();
  return {
    ...actual,
    writeTextAtomic: (path, text, options) => actual.writeTextAtomic(path, text, { ...options, durable: false }),
  };
});
