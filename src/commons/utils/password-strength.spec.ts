import { isGuessablePassword } from './password-strength';

describe('isGuessablePassword', () => {
  const personal = ['awa.kone@example.ci', 'Chez Awa'];

  it.each(['aaaaaaaaaa', '1234567890', '0987654321', 'azertyuiop', 'QWERTYUIOP', 'abcdefghij', 'motdepasse123', 'Abidjan2025'])(
    'CA-052-01 — refuse %s',
    (password) => expect(isGuessablePassword(password, personal)).toBe(true),
  );

  it('CA-052-01 — refuse ce qui contient l’adresse ou le nom de l’établissement', () => {
    expect(isGuessablePassword('chezawa2025', personal)).toBe(true);
    expect(isGuessablePassword('Chez Awa 2025!', personal)).toBe(true);
    expect(isGuessablePassword('awa.kone2025', personal)).toBe(true);
  });

  it('CA-052-01 — accepte un mot de passe solide ; un nom de moins de 4 caractères ne compte pas', () => {
    expect(isGuessablePassword('Baobab-Mangue-17', personal)).toBe(false);
    expect(isGuessablePassword('Motdepasse-solide-1', ['bo@example.ci', 'Bo'])).toBe(false);
  });
});
