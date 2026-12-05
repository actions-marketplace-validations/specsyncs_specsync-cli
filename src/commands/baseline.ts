import path from "node:path";
import pc from "picocolors";
import { baselineKey, toBaselineEntry } from "../comparison/baseline.js";
import { compareRoutes } from "../comparison/compare-routes.js";
import { baselineScope, editBaseline } from "../config/baseline-file.js";
import { resolveCheckConfig, scanRoutes, type ScanOptions } from "./check.js";

export async function baselineCommand(mode: "create" | "prune", options: ScanOptions): Promise<void> {
  try {
    const { config, baseDir } = await resolveCheckConfig(options, process.cwd());
    const file = config.baseline ?? path.join(baseDir, "specsync-baseline.json");
    if (mode === "prune" && !config.baseline) {
      throw new Error("Set a baseline path in the config or pass --baseline before pruning.");
    }

    const { sourceInventory, specInventory } = await scanRoutes(config, baseDir);
    const scope = baselineScope(config, baseDir);
    if (mode === "create") {
      if (sourceInventory.filesScanned === 0) {
        throw new Error("Cannot create a baseline because no Express source files were found.");
      }
      const result = compareRoutes(sourceInventory, specInventory, { baseline: { entries: [] } });
      const created = await editBaseline(file, mode, scope, () => result.discrepancies.map(toBaselineEntry));
      console.log(`Recorded ${created} findings in baseline "${file}".`);
    } else {
      const removed = await editBaseline(file, mode, scope, (previous) => {
        const { entries } = previous;
        const result = compareRoutes(sourceInventory, specInventory, {
          baseline: { entries, scopeChanged: previous.scope !== scope },
        });
        const resolved = new Set(result.baseline?.resolved.map(baselineKey));
        return entries.filter((entry) => !resolved.has(baselineKey(entry)));
      });
      console.log(`Pruned ${removed} resolved findings from baseline "${file}".`);
    }
    process.exitCode = 0;
  } catch (err) {
    console.error(pc.red(pc.bold("✖ ERROR: ")) + (err as Error).message);
    process.exitCode = 1;
  }
}
