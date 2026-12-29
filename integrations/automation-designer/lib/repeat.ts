// `--repeat N` (`ad test`, `ad run`): one timing is misleading (a cold first run can take 1.2 s
// where later runs take 50–150 ms), so the same run is repeated and its times summarised.

export interface RepeatStats {
  min: number;
  median: number;
  max: number;
  /** Every run's time, in run order. */
  values: number[];
}

/** A run of `--repeat` that failed or missed an expectation. */
export interface RepeatFailure {
  /** 1-based run number. */
  run: number;
  code: string;
  message: string;
  /** `ad test`: the run's status (ERROR: it threw, so it has no outputs), HTTP status and outputs. */
  status?: "SUCCESS" | "FAILED" | "ERROR";
  statusCode?: number | null;
  failedStep?: unknown;
  outputs?: Record<string, unknown>;
  /** `ad run`: the failure's details (its status and body). */
  details?: unknown;
  /** The expectations it missed. */
  failed?: unknown[];
}

const round = (n: number) => Math.round(n * 1000) / 1000;

export function repeatStats(values: number[]): RepeatStats {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return { min: round(sorted[0]!), median: round(median), max: round(sorted[sorted.length - 1]!), values: values.map(round) };
}
