import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig({
  test: {
    testTimeout: 60000,
    setupFiles: ["./tests/setup.ts"],
    include: ["tests/**/*.test.ts"],
    poolOptions: {
      workers: {
        singleWorker: true,
        // Durable Object sockets outlive a test; storage isolation cannot snapshot them.
        isolatedStorage: false,
        wrangler: { configPath: "./wrangler.test.toml" },
        miniflare: {
          compatibilityDate: "2024-12-05",
          compatibilityFlags: ["nodejs_compat"],
          bindings: {
            ENVIRONMENT: "test",
            JWT_SECRET: "test-secret-not-used-in-production",
            GOOGLE_CLIENT_ID: "PENDING_APP_OAUTH_CLIENT_ID",
            ACCESS_TOKEN_TTL_SECONDS: "1800",
            REFRESH_TOKEN_TTL_SECONDS: "5184000",
            PBKDF2_ITERATIONS: "1000",
            ASSISTANT_DAILY_LIMIT: "30",
            ASSISTANT_MODEL: "test-model",
            GROQ_API_KEY: "test-groq-key",
            SELF_HEAL_TOKEN: "test-self-heal-token",
            // A phone-code sender for the tests. The real deployment has none until a transport is
            // chosen, which is why the routes answer `sms_not_configured` there and refuse rather
            // than pretending a code went out.
            // The WhatsApp Cloud API, stubbed in the tests. In production these are a Meta app's own
            // values; without them the routes refuse rather than pretending a code went out.
            // No business number in the test environment: that is the state production is in, and it
            // is the branch that has to work tonight (the code is shown, not sent). The webhook is
            // tested directly, which needs the app secret and the phone number id but not this.
            WHATSAPP_NUMBER: "",
            WHATSAPP_PHONE_NUMBER_ID: "1234567890",
            WHATSAPP_ACCESS_TOKEN: "test-wa-token",
            WHATSAPP_APP_SECRET: "test-wa-secret",
            WHATSAPP_VERIFY_TOKEN: "test-wa-verify",
            // Brevo's HTTP API, stubbed in the tests. Free plan: 300 emails a day, no card.
            BREVO_API_KEY: "test-brevo-key",
            EMAIL_FROM: "no-reply@ramadan-plus.test",
          },
        },
      },
    },
  },
});
