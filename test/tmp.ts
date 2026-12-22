import { afterAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Real path of a fresh directory that is removed after the test file. */
export function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hive-")));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
