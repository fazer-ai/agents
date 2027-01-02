// The envelope of the Sentry protocol, as the server and the page send it (docs/error-reporting.md).
// Free of server-only imports, since the page sends events too.

export function envelopeOf(event: { event_id: string }): string {
  const payload = JSON.stringify(event);
  const lines = [
    JSON.stringify({
      event_id: event.event_id,
      sent_at: new Date().toISOString(),
    }),
    JSON.stringify({
      type: "event",
      length: new TextEncoder().encode(payload).byteLength,
      content_type: "application/json",
    }),
    payload,
  ];
  return `${lines.join("\n")}\n`;
}

const DEFAULT_PAUSE_S = 60;

// How long the service asks to be left alone, in seconds. The header lists limits as
// `<seconds>:<categories>:<scope>`, and no category means all of them.
export function pauseAsked(response: Response): number {
  const limits = response.headers.get("x-sentry-rate-limits");
  if (limits) {
    const asked = limits.split(",").map((limit) => {
      const [seconds, categories = ""] = limit.trim().split(":");
      const ours = !categories || categories.split(";").includes("error");
      return ours ? Number(seconds) || DEFAULT_PAUSE_S : 0;
    });
    return Math.max(0, ...asked);
  }
  if (response.status !== 429) return 0;
  return Number(response.headers.get("retry-after")) || DEFAULT_PAUSE_S;
}
