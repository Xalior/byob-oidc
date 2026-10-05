import { config } from './config.ts';
import { createTransport, Transporter } from "nodemailer";
import type Mail from "nodemailer/lib/mailer/index.js";
import type SMTPTransport from "nodemailer/lib/smtp-transport/index.js";

const smtp = config.smtp;

const transportOptions: SMTPTransport.Options = {
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    requireTLS: smtp.require_tls,
};

// nodemailer attempts a login whenever an auth object is present and the
// server offers AUTH, even with an empty user. Send credentials only when a
// user is configured.
if (smtp.auth.user) {
    transportOptions.auth = { user: smtp.auth.user, pass: smtp.auth.pass };
}

// Applied to every message that does not set the field itself.
const messageDefaults: SMTPTransport.Options = {
    from: { name: smtp.from_name, address: smtp.from ?? `noreply@${config.hostname}` },
};
if (smtp.reply_to) {
    messageDefaults.replyTo = smtp.reply_to;
}

export const transporter: Transporter = createTransport(transportOptions, messageDefaults);

// SMTP_FROM is also the envelope sender, so bounces go to it. nodemailer reads
// `envelope` as the full recipient list, so copy to/cc/bcc into it.
if (smtp.from) {
    const envelopeFrom = smtp.from;
    transporter.use('compile', (mail, callback) => {
        if (!mail.data.envelope) {
            mail.data.envelope = {
                from: envelopeFrom,
                to: mail.data.to,
                cc: mail.data.cc,
                bcc: mail.data.bcc,
            } as Mail.Envelope;
        }
        callback();
    });
}

/**
 * Checks the connection to the SMTP server, and the login when credentials
 * are set. A failure is logged as a warning and never thrown, so the server
 * starts while the mail server is down.
 */
export async function verifyTransporter(): Promise<void> {
    try {
        await transporter.verify();
        console.info(`SMTP server ${smtp.host}:${smtp.port} is reachable.`);
    } catch (err: any) {
        console.warn(`WARNING: SMTP server ${smtp.host}:${smtp.port} failed verification: ${err?.message ?? err}`);
    }
}
