export {};

declare global {
  interface Env {
    SESSION_SECRET: string;
    OPENROUTER_API_KEY: string;
    VAPID_PRIVATE_KEY: string;
    TURN_KEY_ID?: string;
    TURN_KEY_API_TOKEN?: string;
  }
}
