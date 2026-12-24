import { generateKeyPairSync } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const vapid = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const vapidPublic = vapid.publicKey.export({ format: "jwk" });
const vapidPrivate = vapid.privateKey.export({ format: "jwk" });
const vapidPublicKey = Buffer.concat([
  Buffer.from([4]),
  Buffer.from(vapidPublic.x ?? "", "base64url"),
  Buffer.from(vapidPublic.y ?? "", "base64url"),
]).toString("base64url");

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          SESSION_SECRET: "test-session-secret-long-enough",
          OPENROUTER_API_KEY: "test-openrouter",
          VAPID_PRIVATE_KEY: vapidPrivate.d ?? "",
          VAPID_PUBLIC_KEY: vapidPublicKey,
          NUDGE_MODEL: "openai/gpt-5.4-mini",
          ROOM_PRICE_USD: "0.25",
          ROOM_DAYS: "30",
        },
      },
    }),
  ],
});
