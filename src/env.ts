/** Identity a hivemind orchestrator hands to the worker processes it launches. */
export interface HiveEnv {
  socket: string;
  name: string;
  root: string;
  fleet: string;
}

const KEYS = {
  socket: "HIVEMIND_SOCKET",
  name: "HIVEMIND_NAME",
  root: "HIVEMIND_ROOT",
  fleet: "HIVEMIND_FLEET",
} as const;

/** Environment assignments that make a spawned omp a worker. */
export function workerEnv(env: HiveEnv): Record<string, string> {
  return {
    [KEYS.socket]: env.socket,
    [KEYS.name]: env.name,
    [KEYS.root]: env.root,
    [KEYS.fleet]: env.fleet,
  };
}

/**
 * Reads the worker identity and removes it from `env`, so that commands the
 * worker runs (nested omp processes included) do not inherit it.
 */
export function takeHiveEnv(
  env: Record<string, string | undefined>,
): HiveEnv | undefined {
  const socket = env[KEYS.socket];
  const name = env[KEYS.name];
  const root = env[KEYS.root];
  const fleet = env[KEYS.fleet];
  for (const key of Object.values(KEYS)) delete env[key];
  return socket && name && root && fleet
    ? { socket, name, root, fleet }
    : undefined;
}

// The host may evaluate this module again on reload, when the variables are already gone.
const store = globalThis as { [key: symbol]: unknown };
const slot = Symbol.for("omp-hivemind.env");
if (!(slot in store)) store[slot] = takeHiveEnv(process.env);

/** Set only in processes launched as hivemind workers. */
export const hiveEnv = store[slot] as HiveEnv | undefined;
