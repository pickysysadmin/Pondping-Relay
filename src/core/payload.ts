// The APNs payload the relay sends (docs/API.md, "APNs payload").
// The visible text is a placeholder: the app's Notification Service Extension fetches
// the real message from the ntfy server and rewrites it.

export interface ApnsPayload {
  aps: {
    alert: { title: string; body: string };
    "mutable-content": 1;
    sound: "default";
  };
  /** Topic hash from the ntfy request path. */
  hash: string;
  /** ntfy message ID from the X-Poll-ID header. */
  poll_id: string;
}

export function apnsPayload(hash: string, pollId: string): ApnsPayload {
  return {
    aps: {
      alert: { title: "Pondping", body: "New message" },
      "mutable-content": 1,
      sound: "default",
    },
    hash,
    poll_id: pollId,
  };
}
