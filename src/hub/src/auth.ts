import type { IncomingHttpHeaders } from 'node:http';

export interface Principal {
  externalId: string;
  name: string;
  email?: string;
}

export const DEV_PRINCIPAL: Principal = {
  externalId: 'dev-user',
  name: 'Dev User',
  email: 'dev@botdesk.local',
};

const OID_CLAIMS = new Set(['http://schemas.microsoft.com/identity/claims/objectidentifier', 'oid']);
const NAME_CLAIMS = new Set(['name', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name']);
const EMAIL_CLAIMS = new Set([
  'preferred_username',
  'email',
  'upn',
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
]);

interface ClientPrincipal {
  claims?: { typ: string; val: string }[];
}

const header = (headers: IncomingHttpHeaders, name: string): string | undefined => {
  const value = headers[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

/**
 * Resolve the caller from request headers.
 *  - `dev`:   a fixed dev user (an `x-botdesk-dev-user` header selects a different one, for multi-user tests).
 *  - `entra`: Container Apps authentication injects `X-MS-CLIENT-PRINCIPAL*` headers after sign-in.
 *             Only trust these on routes the platform authenticates (never on auth-excluded paths).
 */
export function principalFromHeaders(
  headers: IncomingHttpHeaders,
  mode: 'dev' | 'entra',
): Principal | null {
  if (mode === 'dev') {
    const alias = header(headers, 'x-botdesk-dev-user');
    if (alias && /^[A-Za-z0-9_.-]{1,64}$/.test(alias)) {
      return { externalId: `dev-${alias}`, name: `Dev ${alias}`, email: `${alias}@botdesk.local` };
    }
    return DEV_PRINCIPAL;
  }

  const encoded = header(headers, 'x-ms-client-principal');
  let oid: string | undefined;
  let name: string | undefined;
  let email: string | undefined;
  if (encoded) {
    try {
      const parsed = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as ClientPrincipal;
      for (const claim of parsed.claims ?? []) {
        if (OID_CLAIMS.has(claim.typ)) oid ??= claim.val;
        else if (NAME_CLAIMS.has(claim.typ)) name ??= claim.val;
        else if (EMAIL_CLAIMS.has(claim.typ)) email ??= claim.val;
      }
    } catch {
      return null;
    }
  }
  oid ??= header(headers, 'x-ms-client-principal-id');
  email ??= header(headers, 'x-ms-client-principal-name');
  if (!oid) return null;
  return { externalId: oid, name: name ?? email ?? oid, ...(email ? { email } : {}) };
}
