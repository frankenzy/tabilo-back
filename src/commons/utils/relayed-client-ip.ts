import { timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { isIP } from 'node:net';

export const RELAY_SECRET_HEADER = 'x-tabilo-relay-secret';
export const RELAYED_IP_HEADER = 'x-tabilo-client-ip';

function sameSecret(received: string, expected: string): boolean {
  const receivedBytes = Buffer.from(received);
  const expectedBytes = Buffer.from(expected);
  return receivedBytes.length === expectedBytes.length && timingSafeEqual(receivedBytes, expectedBytes);
}

/**
 * L'API reste joignable sans passer par Vercel : l'adresse relayée n'est crue qu'avec le secret partagé.
 * Fastify calcule `request.ip` depuis `x-forwarded-for`, d'où sa réécriture.
 */
export function applyRelayedClientIp(headers: IncomingHttpHeaders, relaySecret: string | null): void {
  const receivedSecret = headers[RELAY_SECRET_HEADER];
  const clientIp = headers[RELAYED_IP_HEADER];
  delete headers[RELAY_SECRET_HEADER];
  delete headers[RELAYED_IP_HEADER];

  if (!relaySecret || typeof receivedSecret !== 'string' || typeof clientIp !== 'string') return;
  if (!sameSecret(receivedSecret, relaySecret) || isIP(clientIp) === 0) return;
  headers['x-forwarded-for'] = clientIp;
}
