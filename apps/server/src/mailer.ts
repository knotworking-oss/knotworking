import nodemailer from "nodemailer";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  /** Optional HTML alternative to `text`. */
  html?: string;
  /** Threading headers and a reply address (service desk replies). */
  replyTo?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
}

export interface Mailer {
  /** False when no SMTP server is configured. */
  configured: boolean;
  send(message: MailMessage): Promise<void>;
}

/** Fail fast instead of hanging a request on an unreachable or stalled SMTP server. */
export const SMTP_TIMEOUTS = {
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 20_000,
};

export const DEFAULT_MAIL_FROM = "Knotworking <no-reply@localhost>";

/** `MAIL_FROM`, or the default when it is unset *or empty* (compose passes an empty string). */
export const mailFrom = (env: Record<string, string | undefined>) => env.MAIL_FROM || DEFAULT_MAIL_FROM;

// SMTP responses, messages and even exception text can contain credentials.
// Only these fixed diagnostic codes may reach a log or a client.
const safeCodes = new Set([
  "EAUTH",
  "ECONNECTION",
  "ECONNREFUSED",
  "EDNS",
  "EENVELOPE",
  "ESOCKET",
  "ETIMEDOUT",
  "ETLS",
]);

export function reportMailFailure(
  kind:
    | "invitation"
    | "password reset"
    | "two-factor notice"
    | "purchase order"
    | "notification"
    | "service desk",
  error: unknown,
) {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const diagnostic = typeof code === "string" && safeCodes.has(code) ? ` (${code})` : "";
  console.error(`[mail] ${kind} delivery failed${diagnostic}`);
  return diagnostic;
}

/** Unsent messages stay private unless a local developer opts into plaintext previews. */
export function createMailer(env: Record<string, string | undefined> = process.env): Mailer {
  if (!env.SMTP_URL) {
    const preview = env.NODE_ENV === "development" && env.DEV_LOG_EMAILS === "1";
    return {
      configured: false,
      async send(message) {
        if (preview) console.info(`[mail preview] ${message.to}: ${message.subject}\n${message.text}`);
      },
    };
  }
  // Nodemailer merges URL options over transport defaults. Never enable protocol traces.
  const transport = smtpTransport(env.SMTP_URL);
  const from = mailFrom(env);
  return {
    configured: true,
    async send(message) {
      await transport.sendMail({ from, ...message });
    },
  };
}

function smtpTransport(connection: string) {
  try {
    const url = new URL(connection);
    if (url.protocol !== "smtp:" && url.protocol !== "smtps:") throw new Error();
    url.searchParams.delete("logger");
    url.searchParams.delete("debug");
    url.searchParams.delete("transactionLog");
    return nodemailer.createTransport({ url: url.href, ...SMTP_TIMEOUTS });
  } catch {
    // URL parsing errors include the raw input, which can contain the SMTP password.
    throw new Error("Invalid SMTP_URL. Check the SMTP scheme and credentials.");
  }
}

/** Collects messages in memory (tests). */
export function createMemoryMailer(): Mailer & { sent: MailMessage[] } {
  const sent: MailMessage[] = [];
  return {
    configured: true,
    sent,
    async send(message) {
      sent.push(message);
    },
  };
}
