// Metrics on Workers Analytics Engine (#15). The METRICS binding in wrangler.jsonc names
// the dataset: `pondping_relay`, or `pondping_relay_preview` for the preview Worker.
//
// One data point per event, in a fixed layout that the Cloudflare Custom Alerts query
// (docs/RUNBOOK.md, "Monitoring and alerts"). Change it only together with them:
//
//   index1, blob1  event kind: fan-out, rate-limited, over-capacity, unavailable
//   blob2          fan-out outcome (pushed, no-apns, error), rate-limit scope, or the
//                  unavailable cause; empty for over-capacity
//   double1-8      fan-out counts: devices, capped (0 or 1), sent, failed, invalid,
//                  notForTopic, held, refused; zero for the other kinds
//
// Counts and names only: no hash, token, poll ID or IP (docs/PRIVACY.md, "Metrics").

import type { MetricEvent, Metrics } from "../core/ports.ts";

export class AnalyticsEngineMetrics implements Metrics {
  /** Without a dataset (a binding left out), recording does nothing. */
  constructor(private readonly dataset: AnalyticsEngineDataset | undefined) {}

  record(event: MetricEvent): void {
    try {
      this.dataset?.writeDataPoint(dataPoint(event));
    } catch {
      // A metric must never fail a request. Nothing to log: the error says nothing useful.
    }
  }
}

export function dataPoint(event: MetricEvent): AnalyticsEngineDataPoint {
  let detail = "";
  let doubles = [0, 0, 0, 0, 0, 0, 0, 0];
  switch (event.kind) {
    case "fan-out": {
      const c = event.counts;
      detail = event.outcome;
      doubles = [
        c.devices,
        c.capped ? 1 : 0,
        c.sent,
        c.failed,
        c.invalid,
        c.notForTopic,
        c.held,
        c.refused,
      ];
      break;
    }
    case "rate-limited":
      detail = event.scope;
      break;
    case "unavailable":
      detail = event.cause;
      break;
    case "over-capacity":
      break;
  }
  return { indexes: [event.kind], blobs: [event.kind, detail], doubles };
}
