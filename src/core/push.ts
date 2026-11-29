// Sending one push and acting on the answer. Used by POST /v1/test-push now and by the
// poll handler in #4.

import type { RelayContext } from "./context.ts";
import type { ApnsPayload } from "./payload.ts";
import type { ApnsResult, ApnsSender, Device } from "./ports.ts";

/**
 * Sends `payload` to `device`. If APNs says the token is dead (410 Unregistered, 400
 * BadDeviceToken or DeviceTokenNotForTopic), deletes every registration for it
 * (docs/API.md, "APNs payload").
 */
export async function pushToDevice(
  ctx: RelayContext & { apns: ApnsSender },
  device: Device,
  payload: ApnsPayload,
): Promise<ApnsResult> {
  const result = await ctx.apns.send(device, payload);
  if (result.kind === "invalid-token") {
    await ctx.storage.deleteToken(device.token);
  }
  return result;
}
