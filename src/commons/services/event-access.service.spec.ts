import type { EventPass } from '@prisma/client';
import { eventAccess, passStatus } from './event-access.service';

const START = new Date('2027-01-02T18:00:00Z');
const END = new Date('2027-01-04T18:00:00Z');
const pass = (values: Partial<EventPass> = {}) => ({ confirmedAt: new Date('2027-01-01T00:00:00Z'), startsAt: START, endsAt: END, cancelledAt: null, ...values }) as EventPass;
const PENDING = pass({ confirmedAt: null, startsAt: null, endsAt: null });
const at = (iso: string) => new Date(iso);

describe('Spec 069 — état d’un pass', () => {
  it('R3 — se déduit des dates, à la milliseconde', () => {
    expect(passStatus(PENDING, START)).toBe('pending_payment');
    expect(passStatus(pass(), new Date(START.getTime() - 1))).toBe('scheduled');
    expect(passStatus(pass(), START)).toBe('active');
    expect(passStatus(pass(), new Date(END.getTime() - 1))).toBe('active');
    expect(passStatus(pass(), END)).toBe('expired');
    expect(passStatus(pass({ cancelledAt: START }), START)).toBe('cancelled');
  });

  it('CA-069-05 — ouvert, clôture de 2 heures, puis pause', () => {
    expect(eventAccess([pass()], at('2027-01-03T00:00:00Z')).phase).toBe('open');
    expect(eventAccess([pass()], END).phase).toBe('closing');
    expect(eventAccess([pass()], at('2027-01-04T19:59:59Z')).phase).toBe('closing');
    expect(eventAccess([pass()], at('2027-01-04T20:00:00Z'))).toEqual({ phase: 'paused', pass: null });
  });

  it('R4 — un pass en cours passe avant celui qui suit', () => {
    expect(eventAccess([PENDING, pass()], at('2027-01-03T00:00:00Z')).phase).toBe('open');
    expect(eventAccess([PENDING, pass()], at('2027-01-05T00:00:00Z'))).toEqual({ phase: 'preparing', pass: PENDING });
  });

  it('CA-069-14 — un pass annulé n’ouvre rien', () => {
    expect(eventAccess([pass({ cancelledAt: START })], at('2027-01-03T00:00:00Z')).phase).toBe('paused');
  });
});
