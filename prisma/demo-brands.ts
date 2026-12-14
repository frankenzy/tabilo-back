// priceMinor en F CFA : l'unité mineure vaut 1.
export type DemoMenu = [category: string, icon: string, items: [name: string, description: string | null, priceMinor: number, isAvailable?: boolean][]][];

export interface DemoBrand {
  tenant: string;
  establishment: string;
  address: string;
  domain: string;
  people: { key: string; firstName: string; lastName: string; role: 'owner' | 'manager' | 'waiter' }[];
  menu: DemoMenu;
}

export const MAQUIS_INTERNAT: DemoBrand = {
  tenant: 'Maquis INTERNAT',
  establishment: 'Maquis INTERNAT',
  address: 'Cocody, Abidjan',
  domain: 'internat.tabilo.local',
  people: [
    { key: 'proprietaire', firstName: 'Ibrahim', lastName: 'Ouattara', role: 'owner' },
    { key: 'gerant', firstName: 'Adjoua', lastName: 'Kouassi', role: 'manager' },
    { key: 'serveur1', firstName: 'Moussa', lastName: 'Traoré', role: 'waiter' },
    { key: 'serveur2', firstName: 'Aya', lastName: 'Koffi', role: 'waiter' },
  ],
  menu: [
    ['Bières', 'beer', [
      ['Bière locale 65 cl', null, 1500],
      ['Guinness', null, 1500],
      ['Heineken', null, 1500],
    ]],
    ['Sucreries', 'cup-soda', [
      ['Coca-Cola', null, 500],
      ['Fanta Orange', null, 500],
      ['Youki Cocktail', null, 500],
    ]],
    ['Jus naturels', 'citrus', [
      ['Bissap', 'Jus d\'hibiscus maison', 500],
      ['Gnamakoudji', 'Jus de gingembre maison', 500],
      ['Jus d\'orange', 'Pressé minute', 500],
    ]],
    ['Vins et cocktails', 'wine', [
      ['Vin rouge', 'Au verre', 2000],
      ['Cocktail de fruits', null, 1000],
    ]],
    ['Eaux', 'glass-water', [
      ['Eau minérale 1,5 L', null, 1000],
      ['Eau gazeuse', null, 700],
    ]],
  ],
};

export const LE_MAQUIS_DEMO: DemoBrand = {
  tenant: 'Démo TABILO',
  establishment: 'Le Maquis (démo)',
  address: 'Plateau, Abidjan',
  domain: 'demo.tabilo.local',
  people: [
    { key: 'gerant', firstName: 'Awa', lastName: 'Koné', role: 'owner' },
    { key: 'salle', firstName: 'Mariam', lastName: 'Diallo', role: 'manager' },
    { key: 'koffi', firstName: 'Koffi', lastName: 'Yao', role: 'waiter' },
    { key: 'fatou', firstName: 'Fatou', lastName: 'Bamba', role: 'waiter' },
    { key: 'serge', firstName: 'Serge', lastName: 'Aka', role: 'waiter' },
  ],
  menu: [
    ['Plats', 'utensils', [
      ['Garba', 'Attiéké, thon frit, piment', 1500],
      ['Alloco poulet', 'Banane plantain frite, poulet braisé', 3000],
      ['Attiéké poisson braisé', 'Carpe braisée, attiéké, oignons', 4500],
      ['Kedjenou de poulet', 'Mijoté à l\'étouffée, riz blanc', 5000, false],
    ]],
    ['Boissons', 'cup-soda', [
      ['Bissap', 'Jus d\'hibiscus maison', 500],
      ['Gnamakoudji', 'Jus de gingembre maison', 500],
      ['Eau minérale 1,5 L', null, 1000],
      ['Bière locale 65 cl', null, 1500],
    ]],
    ['Desserts', 'ice-cream', [
      ['Dêguê', 'Mil et lait caillé', 1000],
      ['Salade de fruits', 'Fruits de saison', 1500],
    ]],
  ],
};
