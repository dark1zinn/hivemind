import { expect, test } from "bun:test";
import manifest from "../package.json";
import {
  DEFAULT_PREFERENCES,
  LAUNCH_MODES,
  LIST_VIEWS,
  OBSERVE_MODES,
  parsePreferences,
  PLACEMENTS,
} from "../src/preferences.ts";

test("stored settings win over defaults, and unusable ones do not count", () => {
  expect(parsePreferences({})).toEqual(DEFAULT_PREFERENCES);
  expect(
    parsePreferences({
      launch: "terminal",
      workerList: "compact",
      statusBadge: false,
      observe: "loud",
      ompCommand: "  ",
      placement: 3,
    }),
  ).toEqual({
    ...DEFAULT_PREFERENCES,
    launch: "terminal",
    workerList: "compact",
    statusBadge: false,
  });
});

// omp draws `/settings` from the manifest alone, so a value only one side knows would be offered and ignored.
test("the settings page offers exactly what the plugin understands", () => {
  const { settings } = manifest.omp;
  const defaults = Object.entries(settings).map(([key, s]) => [key, s.default]);
  expect(Object.fromEntries(defaults)).toEqual(DEFAULT_PREFERENCES);
  expect(settings.launch.values).toEqual([...LAUNCH_MODES]);
  expect(settings.placement.values).toEqual([...PLACEMENTS]);
  expect(settings.observe.values).toEqual([...OBSERVE_MODES]);
  expect(settings.workerList.values).toEqual([...LIST_VIEWS]);
});
