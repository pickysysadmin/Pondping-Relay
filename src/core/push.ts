// Sending one push and acting on the answer. Used by POST /v1/test-push and the poll
// handler (src/core/poll.ts).

import type { RelayContext } from "./context.ts";
import type { ApnsPayload } from "./payload.ts";
import type { ApnsResult, ApnsSender, Device, SendOptions } from "./ports.ts";
import { type DeleteGate, deleteTokenWithinBudget } from "./write-budget.ts";

export interface PushOptions extends SendOptions {
  /** The token is already verified, so a sent push needn't mark it again (#8). */
  verified?: boolean;
  /**
   * Shared by one poll's sends, so once the budget refuses a delete, the rest skip the
   * check (#16).
   */
  gate?: DeleteGate;
  /**
   * When `device` was read from storage (Unix seconds): a dead token's rows written in
   * or after that second are kept, because they may be a re-registration APNs hasn't
   * judged (#13, #25). Defaults to the time just before the send.
   */
  before?: number;
}

/**
 * True for the one dead-token answer that a wrong APNS_TOPIC also gives every send. Its
 * delete is left to the caller (#13): the poll handler deletes only if some other send
 * in the same fan-out got through, and test-push never does.
 */
export function isTopicMismatch(result: ApnsResult): boolean {
  return result.kind === "invalid-token" && result.reason === "DeviceTokenNotForTopic";
}

/**
 * Sends `payload` to `device`. If APNs says the token is dead (410, 400 BadDeviceToken),
 * deletes its registrations (docs/API.md, "APNs payload"), if the day's budget allows
 * (#10, #16); if not, the next push to it tries again, and the expiry job removes it in
 * the end. 400 DeviceTokenNotForTopic is reported but not deleted (`isTopicMismatch`).
 * If APNs accepts it, marks the token verified (#8), unless `verified` says it already is.
 */
export async function pushToDevice(
  ctx: RelayContext & { apns: ApnsSender },
  device: Device,
  payload: ApnsPayload,
  options: PushOptions = {},
): Promise<ApnsResult> {
  const before = options.before ?? ctx.now();
  const result = await ctx.apns.send(device, payload, { mayRetry: options.mayRetry });
  if (result.kind === "invalid-token") {
    if (!isTopicMismatch(result)) {
      await deleteTokenWithinBudget(ctx, device.token, options.gate, before);
    }
  } else if (result.kind === "sent" && !options.verified) {
    try {
      await ctx.storage.markVerified(device);
    } catch {
      // The push went out; a missed mark only means the next one tries again.
    }
  }
  return result;
}
