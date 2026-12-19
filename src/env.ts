export interface Env {
  DB: D1Database;
  /** Workers AI. Only embeddings are used, and the code degrades to lexical search without it. */
  AI?: Ai;
  MEDIA?: R2Bucket;
  MEDIA_KV: KVNamespace;
  INBOX: DurableObjectNamespace;
  /** The fallback relay for calls whose peers cannot reach each other. See durable/call-relay.ts. */
  CALL_RELAY: DurableObjectNamespace;
  ENVIRONMENT: string;
  /** The commit this build came from, passed at deploy time. "unknown" when absent. */
  COMMIT_SHA?: string;
  /** Cloudflare's own identity for the running worker version, when the binding is present. */
  CF_VERSION_METADATA?: { id: string; tag?: string; timestamp?: string };
  JWT_SECRET: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_JWKS_URL?: string;
  ACCESS_TOKEN_TTL_SECONDS: string;
  REFRESH_TOKEN_TTL_SECONDS: string;
  PBKDF2_ITERATIONS: string;
  ASSISTANT_DAILY_LIMIT: string;
  ASSISTANT_MODEL: string;
  /** Workers AI model used when the main provider is out of tokens for the minute. */
  ASSISTANT_AI_MODEL?: string;
  /** Tried when the configured model is rejected outright (400/404) or keeps failing. */
  ASSISTANT_MODEL_FALLBACK?: string;
  ASSISTANT_GLOBAL_DAILY_LIMIT: string;
  GROQ_API_KEY: string;
  GROQ_BASE_URL?: string;
  MEDIA_MAX_IMAGE_BYTES: string;
  MEDIA_MAX_VOICE_BYTES: string;
  MEDIA_MAX_STICKER_BYTES: string;
  MEDIA_MAX_VIDEO_BYTES: string;
  MEDIA_MAX_DOCUMENT_BYTES: string;
  /** The whole project shares this; the free KV plan is 1 GB. */
  MEDIA_TOTAL_CEILING_BYTES: string;
  /** What one account may keep. Defaults: 50 MB and 200 files, and `/v1/config` publishes both. */
  MEDIA_USER_QUOTA_BYTES?: string;
  MEDIA_USER_QUOTA_ITEMS?: string;
  /** Service token for the developer agent that reads and closes self-heal incidents. Unset disables those routes. */
  SELF_HEAL_TOKEN?: string;
  /**
   * The one account allowed to read the report queue. Unset means the queue does not exist and the
   * routes say so: a queue nobody can open is a queue that pretends reports are being reviewed.
   */
  REPORTS_OWNER_USER_ID?: string;
  /** When set, a sign-up that presents it is marked a test account, and the admin routes exist. */
  TEST_ACCOUNT_SECRET?: string;
  /** Extra browser origins allowed to call the API, comma-separated. The app's own is built in. */
  APP_ORIGINS?: string;
  /**
   * "on" turns phone sign-in on. Anything else - including absent - leaves it closed, because a
   * code that can be read off the screen lets anybody sign in as any number.
   */
  PHONE_SIGNIN?: string;
  /**
   * The Firebase service-account JSON for push, as a Worker secret. Unset means push is not
   * configured, and the routes say so rather than pretending a notification was sent.
   */
  FCM_SERVICE_ACCOUNT?: string;
}

export interface AuthUser {
  id: string;
  deviceId: string;
}
