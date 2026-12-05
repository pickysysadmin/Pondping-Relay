// Sending one push and acting on the answer. Used by POST /v1/test-push and the poll
// handler (src/core/poll.ts).

import type { RelayContext } from "./context.ts";
import type { ApnsPayload } from "./payload.ts";
import type { ApnsResult, ApnsSender, Device, SendOptions } from "./ports.ts";
import { deleteTokenWithinBudget } from "./write-budget.ts";

/**
 * Sends `payload` to `device`. If APNs says the token is dead (410 Unregistered, 400
 * BadDeviceToken or DeviceTokenNotForTopic), deletes every registration for it
 * (docs/API.md, "APNs payload"), if the day's write budget allows (#10); if not, the
 * next push to it tries again, and the expiry job removes it in the end. If APNs accepts it, marks the token verified (#8),
 * unless `verified` says it already is.
 */
export async function pushToDevice(
  ctx: RelayContext & { apns: ApnsSender },
  device: Device,
  payload: ApnsPayload,
  options?: SendOptions,
  verified = false,
): Promise<ApnsResult> {
  const result = await ctx.apns.send(device, payload, options);
  if (result.kind === "invalid-token") {
    await deleteTokenWithinBudget(ctx, device.token);
  } else if (result.kind === "sent" && !verified) {
    try {
      await ctx.storage.markVerified(device);
    } catch {
      // The push went out; a missed mark only means the next one tries again.
    }
  }
  return result;
}
