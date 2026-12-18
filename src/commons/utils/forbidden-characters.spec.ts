import { containsForbiddenCharacters } from './forbidden-characters';

describe('containsForbiddenCharacters', () => {
  it('repère NUL et les contrôles de direction, à toute profondeur', () => {
    expect(containsForbiddenCharacters({ note: 'Sans\u0000piment' })).toBe(true);
    expect(containsForbiddenCharacters({ items: [{ note: 'abc\u202Edef' }] })).toBe(true);
    expect(containsForbiddenCharacters(['\u2066'])).toBe(true);
  });

  it('laisse passer retours à la ligne, tabulations, accents et emoji', () => {
    expect(containsForbiddenCharacters({ note: 'Sans piment,\nbien cuit\t🙏 — garba épicé', quantity: 2, done: null })).toBe(false);
  });
});
