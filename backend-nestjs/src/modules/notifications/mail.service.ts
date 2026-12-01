import { Injectable, Logger } from '@nestjs/common';

export type MailResult = { status: 'sent' } | { status: 'skipped'; reason: string } | { status: 'failed'; error: string };

/**
 * Transactional email (password reset links) through an HTTP mail API.
 *
 * MAIL_PROVIDER=sendgrid with SENDGRID_API_KEY and MAIL_FROM. With no
 * provider configured nothing is sent and the caller is told so; staff
 * passwords can then still be reset with an admin-issued link.
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);

  private get config() {
    return {
      provider: (process.env.MAIL_PROVIDER || '').trim().toLowerCase(),
      apiKey: (process.env.SENDGRID_API_KEY || '').trim(),
      from: (process.env.MAIL_FROM || '').trim(),
    };
  }

  get isConfigured(): boolean {
    const { provider, apiKey, from } = this.config;
    return provider === 'sendgrid' && Boolean(apiKey && from);
  }

  async send(input: { to: string; subject: string; text: string }): Promise<MailResult> {
    if (!this.isConfigured) {
      return { status: 'skipped', reason: 'No mail provider configured (MAIL_PROVIDER, SENDGRID_API_KEY, MAIL_FROM).' };
    }
    const { apiKey, from } = this.config;
    try {
      const response = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: input.to }] }],
          from: { email: from },
          subject: input.subject,
          content: [{ type: 'text/plain', value: input.text }],
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        const error = `SendGrid ${response.status}`;
        this.logger.warn(`Mail send failed: ${error}`);
        return { status: 'failed', error };
      }
      return { status: 'sent' };
    } catch (error) {
      this.logger.warn(`Mail send failed: ${String(error)}`);
      return { status: 'failed', error: String(error) };
    }
  }
}
