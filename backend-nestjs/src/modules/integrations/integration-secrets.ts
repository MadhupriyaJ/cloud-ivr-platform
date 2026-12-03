import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'crypto';
import { Logger } from '@nestjs/common';
import { isProduction } from '../auth/auth-crypto';

/**
 * Encryption of per-domain integration secrets (API keys, tokens, client
 * secrets) at rest: AES-256-GCM, key from INTEGRATION_SECRETS_KEY.
 *
 * Outside production, without INTEGRATION_SECRETS_KEY, a key is derived from
 * AUTH_JWT_SECRET so development works; production refuses to store secrets
 * without a dedicated key (rotating the JWT secret must not lose them).
 */

const logger = new Logger('IntegrationSecrets');
let warned = false;

export class IntegrationSecretsKeyMissing extends Error {}

function key(): Buffer {
  const dedicated = (process.env.INTEGRATION_SECRETS_KEY || '').trim();
  if (dedicated.length >= 32) return createHash('sha256').update(dedicated).digest();
  if (dedicated) throw new IntegrationSecretsKeyMissing('INTEGRATION_SECRETS_KEY must be at least 32 characters.');
  if (isProduction()) throw new IntegrationSecretsKeyMissing('Set INTEGRATION_SECRETS_KEY (32+ random characters) to store integration secrets.');
  const fallback = (process.env.AUTH_JWT_SECRET || '').trim();
  if (!fallback) throw new IntegrationSecretsKeyMissing('Set INTEGRATION_SECRETS_KEY to store integration secrets.');
  if (!warned) {
    warned = true;
    logger.warn('INTEGRATION_SECRETS_KEY is not set; integration secrets use a key derived from AUTH_JWT_SECRET (development only).');
  }
  return Buffer.from(hkdfSync('sha256', fallback, 'ivr-integrations', 'integration-secrets', 32));
}

export type IntegrationSecrets = { apiKey?: string; bearerToken?: string; clientSecret?: string };

export function encryptSecrets(secrets: IntegrationSecrets): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()]);
  return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${data.toString('base64url')}`;
}

export function decryptSecrets(ciphertext: string | null | undefined): IntegrationSecrets {
  if (!ciphertext) return {};
  const [version, iv, tag, data] = ciphertext.split('.');
  if (version !== 'v1' || !iv || !tag || !data) throw new Error('Unknown integration secret format.');
  const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  const plain = Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
  return JSON.parse(plain) as IntegrationSecrets;
}
