import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { baselineKey } from "../comparison/baseline.js";
import { normalizeMethod } from "../normalization/paths.js";
import type { BaselineEntry, SpecSyncConfig } from "../types.js";

interface BaselineFile {
  scope: string;
  entries: BaselineEntry[];
}

export function baselineScope(config: SpecSyncConfig, baseDir: string): string {
  const relativePattern = (pattern: string) =>
    (path.isAbsolute(pattern) ? path.relative(baseDir, pattern) : pattern).replace(/\\/g, "/");
  return createHash("sha256").update(JSON.stringify([
    relativePattern(config.openapi),
    config.source.map(relativePattern),
    config.exclude?.map(relativePattern) ?? [],
    config.basePath ?? "",
  ])).digest("hex");
}

function isBaselineEntry(value: unknown): value is BaselineEntry {
  if (!value || typeof value !== "object") return false;
  const { type, method, path, direction, severity } = value as Partial<BaselineEntry>;
  if (typeof method !== "string" || typeof path !== "string" || !path.startsWith("/")) {
    return false;
  }
  try {
    if (normalizeMethod(method) !== method) return false;
  } catch {
    return false;
  }
  return (type === "UNDOCUMENTED_ROUTE" && direction === "source"
      || type === "STALE_SPEC_PATH" && direction === "openapi"
      || type === "METHOD_MISMATCH" && (direction === "source" || direction === "openapi"))
    && (severity === "error" || severity === "warning");
}

export async function readBaseline(file: string): Promise<BaselineFile> {
  try {
    const data: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    if (!data || typeof data !== "object" || !("version" in data) || data.version !== 1
      || !("scope" in data) || typeof data.scope !== "string" || !/^[a-f0-9]{64}$/.test(data.scope)
      || !("entries" in data) || !Array.isArray(data.entries)) {
      throw new Error("Expected a version 1 baseline with a scan scope and entries array.");
    }

    const entries: BaselineEntry[] = [];
    const keys = new Set<string>();
    for (const [index, entry] of data.entries.entries()) {
      if (!isBaselineEntry(entry)) throw new Error(`Invalid baseline entry ${index + 1}.`);
      const key = baselineKey(entry);
      if (keys.has(key)) throw new Error(`Duplicate baseline entry ${index + 1}.`);
      keys.add(key);
      entries.push(entry);
    }
    return { scope: data.scope, entries };
  } catch (error) {
    throw new Error(`Failed to load baseline at "${file}": ${(error as Error).message}`);
  }
}

/**
 * Stages writes next to the target so checks always see a complete snapshot.
 */
export async function editBaseline(
  file: string,
  mode: "create" | "prune",
  scope: string,
  update: (baseline: BaselineFile) => BaselineEntry[]
): Promise<number> {
  try {
    const target = mode === "prune" ? await fs.realpath(file) : file;
    const lock = `${target}.lock`;
    const staged = path.join(lock, "baseline.json");
    await fs.mkdir(lock);
    try {
      const previous = mode === "prune" ? await readBaseline(target) : { scope, entries: [] };
      const next = update(previous);
      const changed = mode === "prune" ? previous.entries.length - next.length : next.length;
      if (mode === "create" || changed > 0) {
        await fs.writeFile(staged, JSON.stringify({ version: 1, scope: previous.scope, entries: next }, null, 2) + "\n");
        if (mode === "create") {
          await fs.link(staged, target);
        } else {
          if (process.platform !== "win32") {
            await fs.chmod(staged, (await fs.stat(target)).mode & 0o777);
          }
          await fs.rename(staged, target);
        }
      }
      return changed;
    } finally {
      await fs.rm(staged, { force: true });
      await fs.rmdir(lock);
    }
  } catch (error) {
    throw new Error(`Failed to ${mode} baseline at "${file}": ${(error as Error).message}`);
  }
}
