import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { UsageError } from '../utils/target';
import type { ApiClient } from './request';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const HELP =
  'Set GOOGLE_APPLICATION_CREDENTIALS (path of a service account key), GSC_CREDENTIALS_JSON (its content) or GSC_ACCESS_TOKEN.';

interface Credentials {
  type?: string;
  client_email?: string;
  private_key?: string;
  client_id?: string;
  client_secret?: string;
  refresh_token?: string;
}

function readCredentials(): Credentials {
  const inline = process.env.GSC_CREDENTIALS_JSON?.trim();
  const file = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (!inline && !file) throw new UsageError(`No Google credentials. ${HELP}`);
  let text = inline;
  if (!text) {
    try {
      text = readFileSync(file!, 'utf8');
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      throw new UsageError(code === 'ENOENT' ? `Google credentials file not found: ${file}` : `Cannot read the Google credentials file ${file} (${code})`);
    }
  }
  try {
    return (JSON.parse(text) as Credentials | null) ?? {};
  } catch {
    // JSON.parse quotes its input in some messages: never print a secret.
    throw new UsageError('The Google credentials are not valid JSON');
  }
}

const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function signAssertion(email: string, privateKey: string, scope: string, now = Math.floor(Date.now() / 1000)): string {
  const claims = { iss: email, scope, aud: TOKEN_URL, iat: now, exp: now + 3600 };
  const content = `${base64url({ alg: 'RS256', typ: 'JWT' })}.${base64url(claims)}`;
  return `${content}.${createSign('RSA-SHA256').update(content).sign(privateKey, 'base64url')}`;
}

/** Access token from a service account, an OAuth refresh token or GSC_ACCESS_TOKEN. */
export async function googleAccessToken(api: ApiClient, scope: string): Promise<string> {
  const token = process.env.GSC_ACCESS_TOKEN?.trim();
  if (token) return token;

  const credentials = readCredentials();
  let parameters: Record<string, string>;
  if (credentials.client_email && credentials.private_key) {
    let assertion: string;
    try {
      assertion = signAssertion(credentials.client_email, credentials.private_key, scope);
    } catch {
      throw new UsageError('The private key of the Google service account is invalid');
    }
    parameters = { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion };
  } else if (credentials.refresh_token && credentials.client_id && credentials.client_secret) {
    parameters = {
      grant_type: 'refresh_token',
      refresh_token: credentials.refresh_token,
      client_id: credentials.client_id,
      client_secret: credentials.client_secret,
    };
  } else {
    throw new UsageError(`Unsupported Google credentials: expected a service account or an authorized user. ${HELP}`);
  }
  const { data } = await api.call<{ access_token?: string } | undefined>({
    service: 'Google authentication',
    url: TOKEN_URL,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(parameters).toString(),
  });
  if (!data?.access_token) throw new Error('Google authentication: no access token in the answer');
  return data.access_token;
}
