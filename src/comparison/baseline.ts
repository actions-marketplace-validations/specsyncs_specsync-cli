import type { BaselineComparison, BaselineEntry, Discrepancy } from "../types.js";

export function baselineKey(entry: BaselineEntry): string {
  return JSON.stringify([entry.type, entry.method, entry.path, entry.direction]);
}

export function toBaselineEntry(discrepancy: Discrepancy): BaselineEntry {
  const { type, method, path, severity, sourceLocation } = discrepancy;
  if (!method) throw new Error(`Cannot baseline a finding without an HTTP method: ${path}`);
  return { type, method, path, direction: sourceLocation ? "source" : "openapi", severity };
}

export function compareBaseline(
  discrepancies: Discrepancy[],
  entries: BaselineEntry[],
  coverageLimited: boolean
): { newFindings: Discrepancy[]; existingFindings: Discrepancy[]; baseline: BaselineComparison } {
  const absent = new Map(entries.map((entry) => [baselineKey(entry), entry]));
  const newFindings: Discrepancy[] = [];
  const existingFindings: Discrepancy[] = [];

  for (const discrepancy of discrepancies) {
    const key = baselineKey(toBaselineEntry(discrepancy));
    const previous = absent.get(key);
    absent.delete(key);
    const increased = previous?.severity === "warning" && discrepancy.severity === "error";
    if (previous && !increased) {
      existingFindings.push({ ...discrepancy, baselineStatus: "existing" });
    } else {
      newFindings.push({ ...discrepancy, baselineStatus: "new" });
    }
  }

  const missing = [...absent.values()];
  return {
    newFindings,
    existingFindings,
    baseline: {
      newCount: newFindings.length,
      existingCount: existingFindings.length,
      resolved: coverageLimited ? [] : missing,
      unverified: coverageLimited ? missing : [],
    },
  };
}
