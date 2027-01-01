import { createEnv } from "@t3-oss/env-core";
import { z } from "zod";
import dotenv from "dotenv";

const DEFAULT_THEME = 'nbn24';

// Load environment variables from .env file
dotenv.config();

// The sample settings had these keys, so they are public
const PUBLIC_COOKIE_KEYS = ['some secret key', 'and also the old rotated away some time ago', 'and one more'];

export const env = createEnv({
    server: {
        // Core
        HOSTNAME: z.string().nonempty("must not be empty"),
        SITE_NAME: z.string().default('OIDC Provider'),
        MODE: z.string().default('dev'),
        PORT: z.coerce.number().default(5000),
        BIND_ADDRESS: z.string().default('0.0.0.0'),
        LOGIN_LABEL: z.string().optional(),
        SESSION_SECRET: z.string().default('session-secret'),
        COOKIE_KEYS: z.string()
          .transform((s) => s.split(',').map((key) => key.trim()).filter(Boolean))
          .refine((keys) => keys.length > 0, "COOKIE_KEYS must not be empty")
          .refine((keys) => !keys.some((key) => PUBLIC_COOKIE_KEYS.includes(key)),
            "COOKIE_KEYS has a key from the old sample settings, which are public. Make your own with: openssl rand -hex 32"),
        CLIENT_ID: z.string().default('SELF'),
        CLIENT_SECRET: z.string().default('SELF_SECRET'),

        // Plugin selectors
        THEME: z.string().default(DEFAULT_THEME),
        PROVIDER: z.string().default('simple-sql'),
        SESSION: z.string().default('redis'),
        MFA: z.string().default('otp'),
        EXTENSIONS: z.string().default(''),

        // External plugin directory (prebuilt JS bundles)
        PLUGIN_DIR: z.string().default('/data/plugins'),

        // Debug
        DEBUG_ADAPTER: z.string().default("false")
          .refine((s) => s === "true" || s === "false")
          .transform((s) => s === "true"),
        DEBUG_ACCOUNT: z.string().default("false")
          .refine((s) => s === "true" || s === "false")
          .transform((s) => s === "true"),
        DEBUG_AUTH: z.string().default("false")
          .refine((s) => s === "true" || s === "false")
          .transform((s) => s === "true"),

        // SMTP (core service — used by MFA and providers)
        SMTP_HOST: z.string().nonempty("SMTP relay must not be empty"),
        SMTP_PORT: z.coerce.number().default(25),
        SMTP_SECURE: z.string().default("false")
          .refine((s) => s === "true" || s === "false")
          .transform((s) => s === "true"),
        SMTP_REQUIRE_TLS: z.string().default("false")
          .refine((s) => s === "true" || s === "false")
          .transform((s) => s === "true"),
        SMTP_USER: z.string().optional(),
        SMTP_PASS: z.string().optional(),
        SMTP_FROM: z.string().email().or(z.literal("")).optional(),
        SMTP_FROM_NAME: z.string().optional(),
        SMTP_REPLY_TO: z.string().email().or(z.literal("")).optional(),

        // Legacy — still validated but read by plugins directly from process.env
        DATABASE_URL: z.string().nonempty("MySQL database URL must not be empty"),
        CACHE_URL: z.string().nonempty("REDIS cache must not be empty"),
        PASSWORD_SALT: z.coerce.number().default(11),
        CLIENT_FEATURES_REGISTRATION: z.string()
          .refine((s) => s === "true" || s === "false")
          .transform((s) => s === "true"),
        PATREON_CLIENT_ID: z.string().optional(),
        PATREON_CLIENT_SECRET: z.string().optional(),
    },

    runtimeEnv: process.env,
    onValidationError: (error) => {
        console.error("Invalid environment variables:", error);
        throw new Error("Invalid environment variables");
    },
});

/** App-level config — no oidc-provider types */
export interface AppConfig {
    provider_url: string;
    hostname: string;
    site_name: string;
    mode: string;
    port: number;
    bind_address: string;
    login_label: string | undefined;
    session_secret: string;
    /** Signs oidc-provider's cookies. The first key signs; all of them verify. */
    cookie_keys: string[];
    client_id: string;
    client_secret: string;
    // Plugin selectors
    theme: string;
    provider: string;
    session: string;
    mfa: string;
    extensions: string;
    plugin_dir: string;
    // Debug
    debug: {
        adapter: boolean;
        account: boolean;
        auth: boolean;
    };
    // SMTP
    smtp: {
        host: string;
        port: number;
        secure: boolean;
        require_tls: boolean;
        auth: {
            user: string | undefined;
            pass: string | undefined;
        };
        /** Sender address and envelope sender. Unset means noreply@<hostname>. */
        from: string | undefined;
        from_name: string;
        reply_to: string | undefined;
    };
    // Legacy (still available for backwards compat)
    database_url: string;
    cache_url: string;
    password: { salt: number };
    client_features: { registration: boolean | undefined };
    patreon: {
        client_id: string | undefined;
        client_secret: string | undefined;
    };
}

export const config: AppConfig = {
    provider_url: `https://${env.HOSTNAME}/`,
    hostname: env.HOSTNAME,
    site_name: env.SITE_NAME,
    mode: env.MODE,
    port: env.PORT,
    bind_address: env.BIND_ADDRESS,
    login_label: env.LOGIN_LABEL,
    session_secret: env.SESSION_SECRET,
    cookie_keys: env.COOKIE_KEYS,
    client_id: env.CLIENT_ID,
    client_secret: env.CLIENT_SECRET,

    // Plugin selectors
    theme: env.THEME,
    provider: env.PROVIDER,
    session: env.SESSION,
    mfa: env.MFA,
    extensions: env.EXTENSIONS,
    plugin_dir: env.PLUGIN_DIR,

    debug: {
        adapter: env.DEBUG_ADAPTER,
        account: env.DEBUG_ACCOUNT,
        auth: env.DEBUG_AUTH,
    },

    smtp: {
        host: env.SMTP_HOST,
        port: env.SMTP_PORT,
        secure: env.SMTP_SECURE,
        require_tls: env.SMTP_REQUIRE_TLS,
        auth: {
            user: env.SMTP_USER,
            pass: env.SMTP_PASS,
        },
        from: env.SMTP_FROM || undefined,
        from_name: env.SMTP_FROM_NAME || env.SITE_NAME,
        reply_to: env.SMTP_REPLY_TO || undefined,
    },

    // Legacy
    database_url: env.DATABASE_URL,
    cache_url: env.CACHE_URL,
    password: { salt: env.PASSWORD_SALT },
    client_features: { registration: env.CLIENT_FEATURES_REGISTRATION },
    patreon: {
        client_id: env.PATREON_CLIENT_ID,
        client_secret: env.PATREON_CLIENT_SECRET,
    },
};
