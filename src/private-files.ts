import { randomUUID } from "node:crypto";
import { access, lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

/** Reject private output anywhere inside a Git checkout, including symlinked parents. */
export async function privatePath(path: string) {
  const target = resolve(path);
  let ancestor = dirname(target);
  const missing: string[] = [];
  while (true) {
    try { ancestor = await realpath(ancestor); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      missing.unshift(basename(ancestor));
      const parent = dirname(ancestor);
      if (parent === ancestor) throw error;
      ancestor = parent;
    }
  }
  let check = ancestor;
  while (true) {
    let exists = false;
    try { await access(join(check, ".git")); exists = true; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (exists) throw new Error("Private output must be outside every Git checkout");
    const parent = dirname(check);
    if (parent === check) break;
    check = parent;
  }
  const directory = join(ancestor, ...missing);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const result = join(directory, basename(target));
  try {
    if ((await lstat(result)).isSymbolicLink()) throw new Error("Private output cannot be a symbolic link");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return result;
}
export async function writePrivateJson(path: string, value: unknown, replace = false) {
  const target = await privatePath(path);
  const temporary = replace ? target + "." + randomUUID() + ".tmp" : target;
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(value, null, 2) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    if (replace) await rename(temporary, target);
  } catch (error) {
    if (replace) await unlink(temporary).catch(() => {});
    throw error;
  }
}
