export const LAUNCH_MODES = ["inline", "terminal"] as const;
export const PLACEMENTS = ["window", "pane"] as const;
export const OBSERVE_MODES = ["wake", "silent"] as const;
export const LIST_VIEWS = ["full", "compact", "hidden"] as const;

export type LaunchMode = (typeof LAUNCH_MODES)[number];
export type Placement = (typeof PLACEMENTS)[number];
export type ObserveMode = (typeof OBSERVE_MODES)[number];
export type ListView = (typeof LIST_VIEWS)[number];

/** What a fleet's own config may decide instead of the user's settings. */
export interface FleetPreferences {
  launch: LaunchMode;
  /** Where terminal-mode workers open. */
  placement: Placement;
  observe: ObserveMode;
  ompCommand: string;
}

/** The plugin's page in omp's `/settings`; `omp.settings` in package.json declares it. */
export interface Preferences extends FleetPreferences {
  workerList: ListView;
  statusBadge: boolean;
}

export const DEFAULT_PREFERENCES: Preferences = {
  launch: "inline",
  placement: "window",
  observe: "wake",
  ompCommand: "omp",
  workerList: "full",
  statusBadge: true,
};

const PLUGIN = "omp-hivemind";

/** Stored settings are hand-editable, so a value omp would not have saved falls back to its default. */
export function parsePreferences(
  stored: Readonly<Record<string, unknown>>,
): Preferences {
  const choice = <T extends string>(
    value: unknown,
    allowed: readonly T[],
    fallback: T,
  ): T => allowed.find((option) => option === value) ?? fallback;
  const { ompCommand, statusBadge } = stored;
  const defaults = DEFAULT_PREFERENCES;
  return {
    launch: choice(stored.launch, LAUNCH_MODES, defaults.launch),
    placement: choice(stored.placement, PLACEMENTS, defaults.placement),
    observe: choice(stored.observe, OBSERVE_MODES, defaults.observe),
    ompCommand:
      typeof ompCommand === "string" && ompCommand.trim()
        ? ompCommand.trim()
        : defaults.ompCommand,
    workerList: choice(stored.workerList, LIST_VIEWS, defaults.workerList),
    statusBadge:
      typeof statusBadge === "boolean" ? statusBadge : defaults.statusBadge,
  };
}

// The host serves both modules. Imported on use, so that an omp build without them only loses
// the settings page instead of failing to load the plugin and its write guard.

/** Reads the settings from omp; a project's `.omp/plugin-overrides.json` wins over the user's. */
export async function loadPreferences(cwd: string): Promise<Preferences> {
  try {
    const { getPluginSettings } =
      await import("@oh-my-pi/pi-coding-agent/extensibility/plugins/loader");
    return parsePreferences(await getPluginSettings(PLUGIN, cwd));
  } catch {
    return DEFAULT_PREFERENCES;
  }
}

/** Saves one setting where `/settings` shows it. */
export async function savePreference<Key extends keyof Preferences>(
  cwd: string,
  key: Key,
  value: Preferences[Key],
): Promise<void> {
  const { PluginManager } =
    await import("@oh-my-pi/pi-coding-agent/extensibility/plugins/manager");
  await new PluginManager(cwd).setPluginSetting(PLUGIN, key, value);
}
