// Progress of the long read loops (index build, method bodies): one stderr line every
// few seconds in both output modes, so an agent can tell a long sweep from a hung one.

import { lifecycle } from "@belzabar/core";

const EVERY_MS = 10_000;

/**
 * `tick(detail?)` per finished item prints `<label>: done/total` when `everyMs` has passed
 * since the start or the last line; the last item prints only after an earlier line did.
 */
export function progressTicker(label: string, total: number, everyMs = EVERY_MS): (detail?: string) => void {
  let done = 0;
  let last = Date.now();
  let said = false;
  return (detail) => {
    done++;
    if (done === total ? !said : Date.now() - last < everyMs) return;
    said = true;
    last = Date.now();
    lifecycle.progress(`${label}: ${done}/${total}${detail ? ` (${detail})` : ""}`);
  };
}
