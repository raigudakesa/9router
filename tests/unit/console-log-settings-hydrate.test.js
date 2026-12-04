import { describe, expect, it, vi, afterEach } from "vitest";

const dbSettings = { current: {} };

vi.mock("@/lib/db/index.js", () => ({
  getSettings: async () => dbSettings.current,
}));

const { mergeWithDefaults } = await import("@/lib/db/repos/settingsRepo.js");
const { getConsoleLogSettings, hydrateConsoleLogSettings, setConsoleLogSettings } =
  await import("@/lib/consoleLogBuffer.js");

afterEach(() => {
  setConsoleLogSettings({ showRequestHeaders: false, showReceivedHeaders: false });
});

describe("console log settings", () => {
  it("migrates the renamed response-headers key", () => {
    const merged = mergeWithDefaults({ consoleLogShowResponseHeaders: true });
    expect(merged.consoleLogShowReceivedHeaders).toBe(true);
  });

  it("keeps an explicit new key authoritative over the old one", () => {
    const merged = mergeWithDefaults({
      consoleLogShowResponseHeaders: true,
      consoleLogShowReceivedHeaders: false,
    });
    expect(merged.consoleLogShowReceivedHeaders).toBe(false);
  });

  it("hydrates the in-memory buffer from persisted settings", async () => {
    dbSettings.current = {
      consoleLogShowRequestHeaders: true,
      consoleLogShowReceivedHeaders: true,
    };
    await hydrateConsoleLogSettings();
    expect(getConsoleLogSettings()).toEqual({
      showRequestHeaders: true,
      showReceivedHeaders: true,
    });
  });
});
