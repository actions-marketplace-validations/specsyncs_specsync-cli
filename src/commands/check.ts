import path from "node:path";
import pc from "picocolors";
import { baselineScope, readBaseline } from "../config/baseline-file.js";
import { loadConfig } from "../config/load-config.js";
import { discoverSourceFiles } from "../discovery/source-files.js";
import { extractExpressRoutes } from "../extractors/express-routes.js";
import { parseOpenApiSpec } from "../openapi/parse-spec.js";
import { compareRoutes } from "../comparison/compare-routes.js";
import { printTerminalReport } from "../reporters/terminal.js";
import { printJsonReport } from "../reporters/json.js";
import { printGitHubAnnotations } from "../reporters/github.js";
import { version } from "../version.js";
import type {
  CheckOptions,
  ComparisonResult,
  SpecSyncConfig,
} from "../types.js";

export type ScanOptions = Omit<CheckOptions, "source"> & { source?: string | string[] };

export async function resolveCheckConfig(options: ScanOptions, cwd: string) {
  // Normalize CLI overrides
  const overrides: Partial<SpecSyncConfig> = {};

  if (options.openapi) {
    overrides.openapi = options.openapi;
  }
  if (options.basePath !== undefined) {
    overrides.basePath = options.basePath;
  }
  if (options.failOn) {
    overrides.failOn = options.failOn;
  }
  if (options.baseline !== undefined) {
    overrides.baseline = options.baseline;
  }
  if (options.source) {
    if (typeof options.source === "string") {
      overrides.source = options.source
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      overrides.source = options.source;
    }
  }

  const config = await loadConfig(cwd, options.config, overrides);

  // If explicit config path was provided, discover source files relative to its directory
  const baseDir = options.config
    ? path.dirname(path.resolve(cwd, options.config))
    : cwd;

  return { config, baseDir };
}

export async function scanRoutes(config: SpecSyncConfig, baseDir: string) {
  const filePaths = await discoverSourceFiles({
    cwd: baseDir,
    sourcePatterns: config.source,
    excludePatterns: config.exclude,
  });

  const sourceInventory = await extractExpressRoutes(filePaths, config.basePath);
  const specInventory = await parseOpenApiSpec(config.openapi, config.basePath);
  return { sourceInventory, specInventory };
}

/**
 * Programmatically runs the SpecSync route-to-spec check and returns the ComparisonResult.
 */
export async function runCheck(
  options: CheckOptions = {},
  cwd: string = process.cwd()
): Promise<ComparisonResult> {
  const { config, baseDir } = await resolveCheckConfig(options, cwd);
  const baseline = config.baseline ? await readBaseline(config.baseline) : undefined;
  const { sourceInventory, specInventory } = await scanRoutes(config, baseDir);
  return compareRoutes(sourceInventory, specInventory, {
    failOn: config.failOn,
    baseline: baseline && {
      entries: baseline.entries,
      scopeChanged: baseline.scope !== baselineScope(config, baseDir),
    },
  });
}

/**
 * Commander action handler for `specsync check`.
 */
export async function checkCommand(
  rawOptions: Record<string, any> = {}
): Promise<void> {
  const options: CheckOptions = {
    config: rawOptions.config,
    source: rawOptions.source,
    openapi: rawOptions.openapi,
    basePath: rawOptions.basePath,
    baseline: rawOptions.baseline,
    format: rawOptions.json ? "json" : "terminal",
    failOn: rawOptions.failOn,
    quiet: Boolean(rawOptions.quiet),
    githubAnnotations: rawOptions.githubAnnotations,
  };

  try {
    const result = await runCheck(options);

    if (!options.quiet) {
      if (options.format === "json") {
        printJsonReport(result);
      } else {
        printTerminalReport(result);
      }
    }

    const shouldAnnotate =
      options.githubAnnotations !== undefined
        ? options.githubAnnotations
        : process.env.GITHUB_ACTIONS === "true";

    if (!options.quiet && shouldAnnotate && options.format !== "json") {
      printGitHubAnnotations(result);
    }

    process.exitCode = result.summary.exitCode;
  } catch (err) {
    const message = (err as Error).message || String(err);

    if (!options.quiet) {
      if (options.format === "json") {
        console.log(
          JSON.stringify(
            {
              specsync: version,
              error: message,
              exitCode: 1,
            },
            null,
            2
          )
        );
      } else {
        console.error(pc.red(pc.bold("✖ ERROR: ")) + message);
      }
    }

    process.exitCode = 1;
  }
}
