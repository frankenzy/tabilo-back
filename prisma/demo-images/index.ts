import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Photos libres de droits de la carte de démonstration (voir CREDITS.md).
 * Clé : nom de l'article ou de la rubrique tel qu'il figure dans le jeu de démonstration.
 */
const BY_NAME: Record<string, string> = {
  Plats: 'rubrique-plats',
  Boissons: 'rubrique-boissons',
  Desserts: 'rubrique-desserts',
  Bières: 'rubrique-bieres',
  Sucreries: 'rubrique-sucreries',
  'Vins et cocktails': 'rubrique-vins-cocktails',
  'Jus en bouteille': 'rubrique-jus-bouteille',
  'Boissons traditionnelles': 'rubrique-traditionnelles',
  'Jus naturels': 'bissap',
  Eaux: 'eau',
  Garba: 'garba',
  'Alloco poulet': 'alloco-poulet',
  'Attiéké poisson braisé': 'attieke-poisson',
  'Kedjenou de poulet': 'kedjenou',
  Bissap: 'bissap',
  Gnamakoudji: 'gnamakoudji',
  'Eau minérale 1,5 L': 'eau',
  'Bière locale 65 cl': 'biere',
  Guinness: 'guinness',
  Heineken: 'heineken',
  'Coca-Cola': 'coca-cola',
  'Fanta Orange': 'fanta-orange',
  'Youki Cocktail': 'youki-cocktail',
  "Jus d'orange": 'jus-orange',
  'Vin rouge': 'vin-rouge',
  'Cocktail de fruits': 'cocktail-fruits',
  'Eau gazeuse': 'eau-gazeuse',
  Bock: 'bock',
  Mützig: 'mutzig',
  'Castel Beer': 'castel-beer',
  'Doppel Munich': 'doppel-munich',
  Desperados: 'desperados',
  Sprite: 'sprite',
  Orangina: 'orangina',
  Vimto: 'vimto',
  Youzou: 'youzou',
  'Malta Guinness': 'malta-guinness',
  Cristaline: 'cristaline',
  'Jus de tamarin': 'jus-tamarin',
  'Jus de baobab': 'jus-baobab',
  'Jus de citron': 'jus-citron',
  'Jus de goyave': 'jus-goyave',
  "Jus d'ananas": 'jus-ananas',
  'Jus de mangue': 'jus-mangue',
  'Bissap en bouteille': 'bissap-bouteille',
  Bandji: 'bandji',
  Tchapalo: 'tchapalo',
  Koutoukou: 'koutoukou',
  Dêguê: 'degue',
  'Salade de fruits': 'salade-fruits',
};

export function demoPhoto(name: string): Buffer<ArrayBuffer> | null {
  const slug = BY_NAME[name];
  return slug ? (readFileSync(join(__dirname, `${slug}.jpg`)) as Buffer<ArrayBuffer>) : null;
}
