import { describe, expect, it } from "vitest";
import { nudgeText } from "../src/agent";
import { NUDGE_USER_AGENT } from "../src/http";

describe("agent integration", () => {
  it("identifies OpenRouter requests with the service User-Agent", async () => {
    let requestHeaders: Headers | undefined;
    const fetcher: typeof fetch = async (_input, init) => {
      requestHeaders = new Headers(init?.headers);
      return new Response(JSON.stringify({
        choices: [{ message: { content: "A reminder." } }],
      }), { status: 200 });
    };
    await nudgeText(
      undefined,
      "due",
      undefined,
      { OPENROUTER_API_KEY: "test-key", NUDGE_MODEL: "openai/gpt-5.4-mini" },
      fetcher,
    );
    expect(requestHeaders?.get("User-Agent")).toBe(NUDGE_USER_AGENT);
  });
});
