import { toCsv } from './exports';

/** Audit sécurité 2026-12-10 : un texte saisi ne doit pas devenir une formule dans le tableur. */
describe('toCsv', () => {
  it('neutralise un texte qui commence par = + - @', () => {
    const csv = toCsv([['=HYPERLINK("http://x")', '+1', '-2', '@SUM(A1)', 'Poulet']]);
    expect(csv).toBe(`\uFEFF"'=HYPERLINK(""http://x"")";'+1;'-2;'@SUM(A1);Poulet\r\n`);
  });

  it('laisse les montants négatifs tels quels', () => {
    expect(toCsv([[-1500, 0]])).toBe('\uFEFF-1500;0\r\n');
  });
});
