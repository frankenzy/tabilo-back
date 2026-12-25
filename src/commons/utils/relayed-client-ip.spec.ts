import Fastify, { type FastifyInstance } from 'fastify';
import { applyRelayedClientIp, RELAY_SECRET_HEADER, RELAYED_IP_HEADER } from './relayed-client-ip';

const SECRET = 'secret-de-relais-de-test-assez-long-0001';
const VERCEL_IP = '76.76.21.9';

function serverWith(relaySecret: string | null): FastifyInstance {
  const server = Fastify({ trustProxy: (_address: string, hop: number) => hop < 1 });
  server.addHook('onRequest', async (request) => applyRelayedClientIp(request.raw.headers, relaySecret));
  server.get('/ip', async (request) => ({ ip: request.ip, headers: Object.keys(request.headers) }));
  return server;
}

async function seenBy(server: FastifyInstance, headers: Record<string, string>): Promise<{ ip: string; headers: string[] }> {
  const response = await server.inject({ url: '/ip', headers: { 'x-forwarded-for': VERCEL_IP, ...headers } });
  return response.json();
}

describe('adresse du visiteur relayée par Vercel', () => {
  it('distingue deux visiteurs arrivés par la même adresse Vercel', async () => {
    const server = serverWith(SECRET);
    const first = await seenBy(server, { [RELAY_SECRET_HEADER]: SECRET, [RELAYED_IP_HEADER]: '160.154.1.1' });
    const second = await seenBy(server, { [RELAY_SECRET_HEADER]: SECRET, [RELAYED_IP_HEADER]: '2001:db8::7' });
    expect([first.ip, second.ip]).toEqual(['160.154.1.1', '2001:db8::7']);
  });

  it.each([
    ['sans secret', { [RELAYED_IP_HEADER]: '160.154.1.1' }],
    ['avec un mauvais secret', { [RELAY_SECRET_HEADER]: 'x'.repeat(SECRET.length), [RELAYED_IP_HEADER]: '160.154.1.1' }],
    ['avec une adresse invalide', { [RELAY_SECRET_HEADER]: SECRET, [RELAYED_IP_HEADER]: 'pas-une-ip' }],
  ])('garde l’adresse du dernier proxy %s', async (_case, headers) => {
    expect((await seenBy(serverWith(SECRET), headers)).ip).toBe(VERCEL_IP);
  });

  it('ignore l’en-tête quand aucun secret n’est configuré', async () => {
    expect((await seenBy(serverWith(null), { [RELAY_SECRET_HEADER]: '', [RELAYED_IP_HEADER]: '160.154.1.1' })).ip).toBe(VERCEL_IP);
  });

  it('retire le secret des en-têtes visibles par les routes', async () => {
    const { headers } = await seenBy(serverWith(SECRET), { [RELAY_SECRET_HEADER]: SECRET, [RELAYED_IP_HEADER]: '160.154.1.1' });
    expect(headers).not.toContain(RELAY_SECRET_HEADER);
  });
});
