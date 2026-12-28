// test/helpers/tmp.ts
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Creates a temp dir and returns its canonical path (macOS /var → /private/var). */
export async function makeTmpDir(prefix = "tropos-test-"): Promise<string> {
  return realpathSync(await mkdtemp(join(tmpdir(), prefix)));
}

export async function removeDir(dir: string): Promise<void> {
  // A container that just stopped may still be letting go of its files (ENOTEMPTY on Docker Desktop).
  for (let attempt = 0; ; attempt++) {
    try {
      return await rm(dir, { recursive: true, force: true });
    } catch (err) {
      if (attempt >= 20 || (err as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw err;
      await Bun.sleep(50);
    }
  }
}

/** A parent for fixtures that must lie outside the sandbox's always-writable /tmp (on Linux, tmpdir() is /tmp). */
export function confinedFixtureBase(): string {
  const t = realpathSync(tmpdir());
  return t === "/tmp" || t.startsWith("/tmp/") ? "/var/tmp" : t;
}
