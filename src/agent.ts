import type { Match } from "../shared/match";
import type { Todo } from "../shared/dag";
import { NUDGE_USER_AGENT } from "./http";

export async function nudgeText(
  todo: Todo | undefined,
  reason: Match["reason"],
  distanceM: number | undefined,
  env: Pick<Env, "OPENROUTER_API_KEY" | "NUDGE_MODEL">,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const title = todo?.title ?? "Your next task";
  const fallback =
    reason === "near" ? `You're near: ${title}` : reason === "overdue" ? `${title} is overdue` : `${title} is due today`;
  if (!env.OPENROUTER_API_KEY) return fallback.slice(0, 140);
  const details = [
    `Task: ${title}`,
    `Reason: ${reason}`,
    todo?.dueDate ? `Due date: ${todo.dueDate}` : "",
    distanceM !== undefined ? `Distance: ${Math.round(distanceM)} metres` : "",
  ]
    .filter(Boolean)
    .join("\n");
  try {
    const response = await fetcher("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
        "User-Agent": NUDGE_USER_AGENT,
      },
      body: JSON.stringify({
        model: env.NUDGE_MODEL,
        temperature: 0.4,
        max_tokens: 80,
        messages: [
          { role: "system", content: "Write one friendly reminder of at most 140 characters, plain text, with no emoji spam. Do not add facts." },
          { role: "user", content: details },
        ],
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return fallback.slice(0, 140);
    const payload = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const text = payload.choices?.[0]?.message?.content?.trim().replace(/\s+/gu, " ");
    if (!text) return fallback.slice(0, 140);
    return [...text].slice(0, 140).join("");
  } catch {
    return fallback.slice(0, 140);
  }
}
