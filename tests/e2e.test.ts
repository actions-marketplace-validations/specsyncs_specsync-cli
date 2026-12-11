import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { runCheck } from "../src/commands/check.js";
import { version } from "../src/version.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const SCENARIOS = path.join(__dirname, "fixtures", "scenarios");
const CLI_PATH = path.join(ROOT_DIR, "src", "cli.ts");

// Register tsx in the child so it can execute the TypeScript entry point.
async function runCli(args: string[], env: NodeJS.ProcessEnv = {}): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number;
}> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", CLI_PATH, ...args],
      {
        cwd: ROOT_DIR,
        timeout: 15000,
        env: { ...process.env, NO_COLOR: "1", GITHUB_ACTIONS: "false", ...env },
      }
    );
    return { stdout, stderr, exitCode: 0 };
  } catch (err: any) {
    return {
      stdout: err.stdout || "",
      stderr: err.stderr || "",
      exitCode: typeof err.code === "number" ? err.code : (err.status ?? 1),
    };
  }
}

// ─── 1. Programmatic E2E (runCheck) ─────────────────────────────────────────

describe("e2e: programmatic runCheck across scenarios", () => {
  it("scenario: all-match produces 0 mismatches and exitCode 0", async () => {
    const configPath = path.join(SCENARIOS, "all-match", "specsync.json");
    const result = await runCheck(
      { config: configPath },
      path.dirname(configPath)
    );

    expect(result.discrepancies).toHaveLength(0);
    expect(result.summary.mismatches).toBe(0);
    expect(result.summary.hasErrors).toBe(false);
    expect(result.summary.exitCode).toBe(0);
  });

  it("scenario: undocumented-route produces exitCode 1 and flags route", async () => {
    const configPath = path.join(SCENARIOS, "undocumented-route", "specsync.json");
    const result = await runCheck(
      { config: configPath },
      path.dirname(configPath)
    );

    expect(result.discrepancies).toHaveLength(1);
    expect(result.discrepancies[0].type).toBe("UNDOCUMENTED_ROUTE");
    expect(result.discrepancies[0].method).toBe("DELETE");
    expect(result.discrepancies[0].path).toBe("/users/{id}");
    expect(result.summary.exitCode).toBe(1);
  });

  it("scenario: stale-spec-path produces exitCode 1 and flags stale path", async () => {
    const configPath = path.join(SCENARIOS, "stale-spec-path", "specsync.json");
    const result = await runCheck(
      { config: configPath },
      path.dirname(configPath)
    );

    expect(result.discrepancies).toHaveLength(1);
    expect(result.discrepancies[0].type).toBe("STALE_SPEC_PATH");
    expect(result.discrepancies[0].method).toBe("GET");
    expect(result.discrepancies[0].path).toBe("/legacy-reports");
    expect(result.summary.exitCode).toBe(1);
  });

  it("scenario: method-mismatch produces exitCode 1 and flags methods", async () => {
    const configPath = path.join(SCENARIOS, "method-mismatch", "specsync.json");
    const result = await runCheck(
      { config: configPath },
      path.dirname(configPath)
    );

    expect(result.discrepancies.length).toBeGreaterThan(0);
    for (const d of result.discrepancies) {
      expect(d.type).toBe("METHOD_MISMATCH");
    }
    expect(result.summary.exitCode).toBe(1);
  });

  it("scenario: dynamic-routes-warning respects failOn severity modes", async () => {
    const configPath = path.join(SCENARIOS, "dynamic-routes-warning", "specsync.json");
    const scenarioDir = path.dirname(configPath);

    // Default failOn="error": warning does NOT fail
    const resDefault = await runCheck({ config: configPath }, scenarioDir);
    expect(resDefault.limitations).toHaveLength(1);
    expect(resDefault.summary.exitCode).toBe(0);

    // With failOn="warning": warning DOES fail
    const resWarn = await runCheck(
      { config: configPath, failOn: "warning" },
      scenarioDir
    );
    expect(resWarn.summary.exitCode).toBe(1);
  });

  it("respects failOn='never' override", async () => {
    const configPath = path.join(SCENARIOS, "undocumented-route", "specsync.json");
    const result = await runCheck(
      { config: configPath, failOn: "never" },
      path.dirname(configPath)
    );

    expect(result.discrepancies).toHaveLength(1);
    expect(result.summary.exitCode).toBe(0);
  });
});

describe("e2e: Express drift baseline", () => {
  let workspace: string;
  let config: string;
  let baseline: string;
  let app: string;

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), "specsync baseline "));
    await fs.cp(path.join(SCENARIOS, "undocumented-route"), workspace, { recursive: true });
    config = path.join(workspace, "specsync.json");
    baseline = path.join(workspace, "known drift.json");
    app = path.join(workspace, "app.ts");
    await fs.writeFile(config, JSON.stringify({
      source: ["app.ts"],
      openapi: "openapi.yaml",
      baseline: "known drift.json",
    }));
  });

  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
  });

  it("acknowledges existing drift across a line move and fails until a new route is documented", async () => {
    const created = await runCli(["baseline", "create", "-c", config]);
    expect(created.exitCode, created.stderr).toBe(0);
    expect(JSON.parse(await fs.readFile(baseline, "utf8"))).toEqual({
      version: 1,
      scope: expect.stringMatching(/^[a-f0-9]{64}$/),
      entries: [{
        type: "UNDOCUMENTED_ROUTE",
        method: "DELETE",
        path: "/users/{id}",
        direction: "source",
        severity: "error",
      }],
    });

    const unchanged = await runCli(["check", "-c", config, "--json"]);
    expect(unchanged.exitCode).toBe(0);
    expect(JSON.parse(unchanged.stdout)).toMatchObject({
      baseline: { newCount: 0, existingCount: 1, resolved: [], unverified: [] },
      discrepancies: [{ baselineStatus: "existing" }],
    });

    const originalApp = await fs.readFile(app, "utf8");
    await fs.writeFile(app, "\n\n" + originalApp);
    const moved = await runCheck({ config }, workspace);
    expect(moved.summary.exitCode).toBe(0);
    expect(moved.discrepancies[0]).toMatchObject({
      baselineStatus: "existing",
      sourceLocation: { line: 11 },
    });

    await fs.appendFile(app, '\napp.post("/z-invoices", (req, res) => res.sendStatus(201));\n');
    const terminal = await runCli(["check", "-c", config]);
    expect(terminal.exitCode).toBe(1);
    expect(terminal.stdout).toContain("1 new · 1 existing · 0 resolved");
    expect(terminal.stdout).toContain("POST /z-invoices");
    expect(terminal.stdout.indexOf("POST /z-invoices"))
      .toBeLessThan(terminal.stdout.indexOf("DELETE /users/{id}"));
    const newOnly = await runCli(["check", "-c", config, "--github-annotations"]);
    expect(newOnly.stdout.match(/^::error /gm)).toHaveLength(1);
    expect(newOnly.stdout).toMatch(/^::error .*POST \/z-invoices/m);

    await fs.appendFile(path.join(workspace, "openapi.yaml"), [
      "  /z-invoices:", "    post:", "      responses:", '        "201":', "          description: Created", "",
    ].join("\n"));
    const fixed = await runCli(["check", "-c", config, "--json"]);
    expect(fixed.exitCode).toBe(0);
    expect(JSON.parse(fixed.stdout).baseline).toMatchObject({ newCount: 0, existingCount: 1 });
  }, 20_000);

  it("reports a setup error for missing, unreadable, or malformed baselines", async () => {
    const check = ["check", "-c", config, "--json"];
    const missing = await runCli(check);
    expect(missing.exitCode).toBe(1);
    expect(JSON.parse(missing.stdout).error).toMatch(/baseline.*known drift\.json/i);

    await fs.mkdir(baseline);
    const unreadable = await runCli(check);
    expect(unreadable.exitCode).toBe(1);
    expect(JSON.parse(unreadable.stdout).error).toMatch(/baseline.*known drift\.json/i);

    await fs.rmdir(baseline);
    await fs.writeFile(baseline, JSON.stringify({ version: 1, scope: "0".repeat(64), entries: [{}] }));
    const malformed = await runCli(check);
    expect(malformed.exitCode).toBe(1);
    expect(JSON.parse(malformed.stdout).error).toMatch(/baseline.*entry/i);
  });

  it("preserves the original snapshot until explicit pruning and detects reintroduced drift", async () => {
    const original = await fs.readFile(app, "utf8");
    const create = ["baseline", "create", "-c", config];
    expect((await runCli(create)).exitCode).toBe(0);
    const saved = await fs.readFile(baseline, "utf8");

    await fs.copyFile(path.join(SCENARIOS, "all-match", "app.ts"), app);
    await fs.copyFile(path.join(SCENARIOS, "all-match", "openapi.yaml"), path.join(workspace, "openapi.yaml"));
    const fixed = await runCheck({ config }, workspace);
    expect(fixed.baseline?.resolved).toMatchObject([{ method: "DELETE", path: "/users/{id}" }]);
    expect(await fs.readFile(baseline, "utf8")).toBe(saved);
    expect((await runCli(create)).exitCode).toBe(1);
    expect(await fs.readFile(baseline, "utf8")).toBe(saved);

    await fs.appendFile(app, '\nconst dynamicPath = process.env.ROUTE;\napp.route(dynamicPath).delete(() => {});\n');
    const limited = await runCheck({ config }, workspace);
    expect(limited.limitations).toHaveLength(1);
    expect(limited.baseline).toMatchObject({ resolved: [], unverified: [{ path: "/users/{id}" }] });
    const prune = ["baseline", "prune", "-c", config];
    expect((await runCli(prune)).exitCode).toBe(0);
    expect(await fs.readFile(baseline, "utf8")).toBe(saved);

    await fs.copyFile(path.join(SCENARIOS, "all-match", "app.ts"), app);
    if (process.platform !== "win32") {
      const link = path.join(workspace, "baseline link.json");
      await fs.chmod(baseline, 0o600);
      await fs.symlink(baseline, link);
      expect((await runCli([...prune, "--baseline", link])).exitCode).toBe(0);
      expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
      expect((await fs.stat(baseline)).mode & 0o777).toBe(0o600);
    } else {
      expect((await runCli(prune)).exitCode).toBe(0);
    }
    expect(JSON.parse(await fs.readFile(baseline, "utf8")).entries).toEqual([]);

    await fs.copyFile(path.join(SCENARIOS, "undocumented-route", "openapi.yaml"), path.join(workspace, "openapi.yaml"));
    await fs.writeFile(app, original);
    const reintroduced = await runCheck({ config }, workspace);
    expect(reintroduced.summary.exitCode).toBe(1);
    expect(reintroduced.discrepancies[0].baselineStatus).toBe("new");
  }, 20_000);

  it("leaves drift unverified when a check covers fewer source files than the baseline", async () => {
    await fs.rename(app, path.join(workspace, "routes.ts"));
    await fs.copyFile(path.join(SCENARIOS, "all-match", "app.ts"), app);
    await fs.writeFile(config, JSON.stringify({
      source: ["app.ts", "routes.ts"],
      openapi: "openapi.yaml",
      baseline: "known drift.json",
    }));
    const created = await runCli(["baseline", "create", "-c", config]);
    expect(created.exitCode, created.stderr).toBe(0);
    const saved = await fs.readFile(baseline, "utf8");

    const narrowed = await runCheck({ config, source: ["app.ts"] }, workspace);
    expect(narrowed.baseline).toMatchObject({
      scopeChanged: true,
      resolved: [],
      unverified: [{ method: "DELETE", path: "/users/{id}" }],
    });
    const pruned = await runCli(["baseline", "prune", "-c", config, "--source", "app.ts"]);
    expect(pruned.exitCode, pruned.stderr).toBe(0);
    expect(await fs.readFile(baseline, "utf8")).toBe(saved);
  });

  it("reports referenced OpenAPI paths as unverified and still catches unrelated new drift", async () => {
    const spec = path.join(workspace, "openapi.yaml");
    await fs.copyFile(path.join(SCENARIOS, "method-mismatch", "app.ts"), app);
    await fs.copyFile(path.join(SCENARIOS, "method-mismatch", "openapi.yaml"), spec);
    const created = await runCli(["baseline", "create", "-c", config]);
    expect(created.exitCode, created.stderr).toBe(0);

    await fs.writeFile(spec, [
      "openapi: 3.0.3", "paths:", "  /orders:", "    $ref: './orders.yaml'", "",
    ].join("\n"));
    const limited = await runCheck({ config }, workspace);
    expect(limited.summary.exitCode).toBe(0);
    expect(limited.discrepancies).toEqual([]);
    expect(limited.limitations).toMatchObject([{ type: "UNRESOLVED_SPEC_PATH" }]);
    expect(limited.baseline?.unverified.length).toBeGreaterThan(0);

    await fs.appendFile(app, '\napp.get(["/new", process.env.OTHER_ROUTE], () => {});\n');
    const newDrift = await runCheck({ config }, workspace);
    expect(newDrift.summary.exitCode).toBe(1);
    expect(newDrift.discrepancies).toMatchObject([{ path: "/new", baselineStatus: "new" }]);
    expect(newDrift.limitations).toContainEqual(expect.objectContaining({ type: "DYNAMIC_ROUTE" }));
  });

  it("flags severity increases at the existing thresholds", async () => {
    const scenario = path.join(SCENARIOS, "dynamic-routes-warning");
    await fs.copyFile(path.join(scenario, "app.ts"), app);
    await fs.copyFile(path.join(scenario, "openapi.yaml"), path.join(workspace, "openapi.yaml"));
    const created = await runCli(["baseline", "create", "-c", config]);
    expect(created.exitCode, created.stderr).toBe(0);

    const source = await fs.readFile(app, "utf8");
    await fs.writeFile(app, source.replace(/app\.get\(dynamicEndpoint,[\s\S]*?\n\}\);\n/, ""));
    const current = await runCheck({ config }, workspace);
    expect(current.baseline).toMatchObject({ newCount: 1, existingCount: 0, resolved: [] });
    expect(current.discrepancies[0]).toMatchObject({ severity: "error", baselineStatus: "new" });
    expect(current.summary.exitCode).toBe(1);
    expect((await runCheck({ config, failOn: "never" }, workspace)).summary.exitCode).toBe(0);
  });
});

// ─── 2. Process-Level CLI Invocations ───────────────────────────────────────

describe("e2e: CLI process execution", () => {
  const annotationModes = [
    { mode: "auto-detected", githubActions: "true", flags: [] },
    {
      mode: "explicitly enabled",
      githubActions: "false",
      flags: ["--github-annotations"],
    },
  ];

  it("prints help and exits 0 on `check --help`", async () => {
    const { stdout, exitCode } = await runCli(["check", "--help"]);

    expect(exitCode).toBe(0);
    expect(stdout).toContain("Usage: specsync check");
    expect(stdout).toContain("--config");
    expect(stdout).toContain("--openapi");
    expect(stdout).toContain("--json");
    expect(stdout).toContain("--fail-on");
    expect(stdout).toContain("--quiet");
  });

  it("exits 0 and outputs clean summary for all-match scenario", async () => {
    const configPath = path.join(SCENARIOS, "all-match", "specsync.json");
    const { stdout, exitCode } = await runCli(["check", "-c", configPath]);

    expect(exitCode).toBe(0);
    expect(stdout).toContain("All routes and OpenAPI operations match");
  });

  it("exits 1 and outputs error report for undocumented-route scenario", async () => {
    const configPath = path.join(SCENARIOS, "undocumented-route", "specsync.json");
    const { stdout, exitCode } = await runCli(["check", "-c", configPath]);

    expect(exitCode).toBe(1);
    expect(stdout).toContain("ERROR");
    expect(stdout).toContain("Undocumented Route");
    expect(stdout).toContain("DELETE /users/{id}");
  });

  it("outputs valid JSON with --json flag", async () => {
    const configPath = path.join(SCENARIOS, "undocumented-route", "specsync.json");
    const { stdout, exitCode } = await runCli(["check", "-c", configPath, "--json"]);

    expect(exitCode).toBe(1);
    const parsed = JSON.parse(stdout);
    expect(parsed.specsync).toBe(version);
    expect(parsed.summary.exitCode).toBe(1);
    expect(parsed.discrepancies).toHaveLength(1);
    expect(parsed.discrepancies[0].type).toBe("UNDOCUMENTED_ROUTE");
  });

  it.each(annotationModes)(
    "suppresses output with --quiet and $mode annotations",
    async ({ githubActions, flags }) => {
      const configPath = path.join(SCENARIOS, "undocumented-route", "specsync.json");
      const { stdout, stderr, exitCode } = await runCli(
        ["check", "-c", configPath, "--quiet", ...flags],
        { GITHUB_ACTIONS: githubActions }
      );

      expect(exitCode).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toBe("");
    }
  );

  it("exits 0 with --fail-on never even when drift exists", async () => {
    const configPath = path.join(SCENARIOS, "undocumented-route", "specsync.json");
    const { exitCode } = await runCli([
      "check",
      "-c",
      configPath,
      "--fail-on",
      "never",
    ]);

    expect(exitCode).toBe(0);
  });

  it.each(annotationModes)(
    "outputs $mode GitHub Actions annotations",
    async ({ githubActions, flags }) => {
      const configPath = path.join(SCENARIOS, "undocumented-route", "specsync.json");
      const { stdout, exitCode } = await runCli(["check", "-c", configPath, ...flags], {
        GITHUB_ACTIONS: githubActions,
      });

      expect(exitCode).toBe(1);
      expect(stdout).toContain("::error ");
      expect(stdout).toContain("title=UNDOCUMENTED_ROUTE");
    }
  );

  it("suppresses GitHub Actions annotations when --no-github-annotations is passed", async () => {
    const configPath = path.join(SCENARIOS, "undocumented-route", "specsync.json");
    const { stdout, exitCode } = await runCli(
      ["check", "-c", configPath, "--no-github-annotations"],
      { GITHUB_ACTIONS: "true" }
    );

    expect(exitCode).toBe(1);
    expect(stdout).not.toContain("::error ");
  });

  it("exits 1 with clear error message when config file is missing", async () => {
    const { stderr, exitCode } = await runCli([
      "check",
      "-c",
      "non-existent-config.json",
    ]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain("ERROR");
    expect(stderr).toContain("Failed to load config file");
  });
});
