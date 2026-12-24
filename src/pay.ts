import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { ExactSvmScheme } from "@x402/svm/exact/server";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import type { MiddlewareHandler } from "hono";
import { NUDGE_USER_AGENT } from "./http";

type PaymentEnv = Pick<
  Env,
  "FACILITATOR_URL" | "EVM_NETWORK" | "SVM_NETWORK" | "PAY_TO_EVM" | "PAY_TO_SVM"
>;

type PaymentOptions = {
  price: string | number;
  description: string;
  unpaidMessage: string;
};

const x402Payments = new Map<string, MiddlewareHandler>();

export function x402PaymentMiddleware(
  env: PaymentEnv,
  route: string,
  options: PaymentOptions,
): MiddlewareHandler {
  const key = [
    route,
    env.FACILITATOR_URL,
    env.EVM_NETWORK,
    env.SVM_NETWORK,
    env.PAY_TO_EVM,
    env.PAY_TO_SVM,
    options.price,
    options.description,
    options.unpaidMessage,
  ].join("|");
  const cached = x402Payments.get(key);
  if (cached) return cached;
  const server = new x402ResourceServer(
    new HTTPFacilitatorClient({
      url: env.FACILITATOR_URL,
      timeoutMs: 30_000,
      createAuthHeaders: async () => ({
        verify: { "User-Agent": NUDGE_USER_AGENT },
        settle: { "User-Agent": NUDGE_USER_AGENT },
        supported: { "User-Agent": NUDGE_USER_AGENT },
        bazaar: { "User-Agent": NUDGE_USER_AGENT },
      }),
    }),
  )
    .register(env.EVM_NETWORK as `${string}:${string}`, new ExactEvmScheme())
    .register(env.SVM_NETWORK as `${string}:${string}`, new ExactSvmScheme());
  const price = `$${String(options.price)}`;
  const handler = paymentMiddleware(
    {
      [route]: {
        accepts: [
          {
            scheme: "exact",
            price,
            network: env.EVM_NETWORK as `${string}:${string}`,
            payTo: env.PAY_TO_EVM,
            maxTimeoutSeconds: 300,
          },
          {
            scheme: "exact",
            price,
            network: env.SVM_NETWORK as `${string}:${string}`,
            payTo: env.PAY_TO_SVM,
            maxTimeoutSeconds: 300,
          },
        ],
        description: options.description,
        mimeType: "application/json",
        serviceName: "wetware nudge",
        unpaidResponseBody: () => ({
          contentType: "application/json",
          body: { error: "payment_required", message: options.unpaidMessage },
        }),
      },
    },
    server,
  );
  x402Payments.set(key, handler);
  return handler;
}
