import { execFile } from "node:child_process";
import { appendFile, copyFile, mkdir, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { config } from "./config.js";

const run = promisify(execFile);

/** Bridge-owned project rules copied into every room folder (SDK agents load .cursor/rules). */
const RULE_FILES = ["bridge-eficiencia.mdc"];
const SOURCE_DIR = resolve(config.publicDir, "..", "deploy", "room-rules");

async function sameContent(a: string, b: string): Promise<boolean> {
  try {
    const [x, y] = await Promise.all([readFile(a), readFile(b)]);
    return x.equals(y);
  } catch {
    return false;
  }
}

/** Keep the copied rule out of `git status` when the repo does not already ignore it. */
async function excludeFromGit(folder: string, relPath: string): Promise<void> {
  try {
    await run("git", ["-C", folder, "check-ignore", "-q", relPath]);
    return; // already ignored (e.g. .gitignore has .cursor/)
  } catch {
    // exit 1 = not ignored; anything else (no repo) is handled below
  }
  let commonDir: string;
  try {
    const { stdout } = await run("git", ["-C", folder, "rev-parse", "--git-common-dir"]);
    commonDir = stdout.trim();
  } catch {
    return; // not a git repo: nothing to keep clean
  }
  const gitDir = isAbsolute(commonDir) ? commonDir : resolve(folder, commonDir);
  const exclude = join(gitDir, "info", "exclude");
  const line = `/${relPath}`;
  const current = await readFile(exclude, "utf8").catch(() => "");
  if (current.split("\n").some((l) => l.trim() === line)) return;
  await mkdir(join(gitDir, "info"), { recursive: true });
  await appendFile(exclude, `${current && !current.endsWith("\n") ? "\n" : ""}# cursor-web-bridge room rule\n${line}\n`);
}

/** Copy the bridge rules into one room folder. Idempotent; never throws. */
export async function installRoomRules(folder: string): Promise<void> {
  for (const name of RULE_FILES) {
    const src = join(SOURCE_DIR, name);
    const relPath = join(".cursor", "rules", name);
    const dest = join(folder, relPath);
    try {
      if (!(await sameContent(src, dest))) {
        await mkdir(join(folder, ".cursor", "rules"), { recursive: true });
        await copyFile(src, dest);
        console.log(`[rules] installed ${relPath} in ${folder}`);
      }
      await excludeFromGit(folder, relPath);
    } catch (err) {
      console.warn(`[rules] ${name} in ${folder}:`, err instanceof Error ? err.message : err);
    }
  }
}
