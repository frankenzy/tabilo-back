import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { xlsx } from './xlsx';

/** Spec 057, R16 : le classeur s'ouvre avec un tableur standard (openpyxl). */
describe('xlsx', () => {
  it('produit un classeur lisible, feuilles, textes et nombres compris', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'tabilo-xlsx-')), 'finance.xlsx');
    writeFileSync(
      file,
      xlsx([
        { name: 'Dépenses', rows: [['Libellé', 'Montant'], ['Impression <200> QR & co', 30000], ['Vide', null]] },
        { name: 'Récapitulatif', rows: [['Mois', 'Résultat'], ['2026-12', -1500]] },
      ]),
    );
    const script = [
      'import sys, openpyxl',
      'wb = openpyxl.load_workbook(sys.argv[1])',
      'print(wb.sheetnames)',
      'print([[c.value for c in row] for row in wb["Dépenses"].iter_rows()])',
      'print(wb["Récapitulatif"]["B2"].value)',
    ].join('\n');
    let output = '';
    try {
      output = execFileSync('python3', ['-c', script, file]).toString();
    } catch (error) {
      const { status, stderr } = error as { status?: number; stderr?: Buffer };
      if (status === undefined || stderr?.toString().includes('ModuleNotFoundError')) return; // python3 ou openpyxl absent : test ignoré
      throw error;
    }
    expect(output).toContain("['Dépenses', 'Récapitulatif']");
    expect(output).toContain("['Impression <200> QR & co', 30000]");
    expect(output).toContain("['Vide', None]");
    expect(output).toContain('-1500');
  });
});
