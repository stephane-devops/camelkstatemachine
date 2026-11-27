export const STATIONS = {
  RegisterOrder: { x: 100, y: 210, label: 'Register order', fn: 'register-order' },
  AssessRisk: { x: 290, y: 130, label: 'Assess risk', fn: 'assess-risk' },
  ReserveStock: { x: 480, y: 210, label: 'Reserve stock', fn: 'reserve-stock' },
  AuthorizePayment: { x: 670, y: 130, label: 'Authorize payment', fn: 'authorize-payment' },
  CreateShipment: { x: 860, y: 210, label: 'Create shipment', fn: 'create-shipment' },
  NotifyCustomer: { x: 1050, y: 130, label: 'Notify customer', fn: 'notify-customer' },
  VoidPayment: { x: 670, y: 340, label: 'Void payment', fn: 'void-payment', compensation: true },
  ReleaseStock: { x: 480, y: 340, label: 'Release stock', fn: 'release-stock', compensation: true },
};

/** `x/y` est le point d’arrivée du payload ; `badge` décale le statut final pour qu’il reste lisible. */
export const FINS = {
  SUCCES: { x: 1150, y: 210, badge: 66, statut: 'SUCCEEDED' },
  ECHEC: { x: 352, y: 340, badge: -66, statut: 'FAILED' },
};

export const SEGMENTS = [
  { de: 'RegisterOrder', vers: 'AssessRisk' },
  { de: 'AssessRisk', vers: 'ReserveStock', choix: 'CheckRisk' },
  { de: 'ReserveStock', vers: 'AuthorizePayment', choix: 'CheckStock' },
  { de: 'AuthorizePayment', vers: 'CreateShipment', choix: 'CheckPayment' },
  { de: 'CreateShipment', vers: 'NotifyCustomer', choix: 'CheckShipment' },
  { de: 'NotifyCustomer', vers: 'SUCCES' },
  { de: 'AuthorizePayment', vers: 'ReleaseStock', compensation: true },
  { de: 'CreateShipment', vers: 'VoidPayment', compensation: true },
  { de: 'VoidPayment', vers: 'ReleaseStock', compensation: true },
  { de: 'ReleaseStock', vers: 'ECHEC', compensation: true },
];

const tronc = ['RegisterOrder', 'AssessRisk', 'ReserveStock', 'AuthorizePayment']
  .map(etat => ({ station: etat, etat }));

export const SCENARIOS = [
  {
    id: 'nominal',
    titre: 'Successful order',
    commande: 'ORD-1001',
    etapes: [
      ...tronc,
      { station: 'CreateShipment', etat: 'CreateShipment' },
      { station: 'NotifyCustomer', etat: 'NotifyCustomer' },
    ],
    fin: 'SUCCES',
  },
  {
    id: 'paiement',
    titre: 'Payment declined',
    commande: 'ORD-1002',
    etapes: [
      ...tronc.slice(0, 3),
      { station: 'AuthorizePayment', etat: 'AuthorizePayment', refus: { choix: 'CheckPayment', vers: 'ReleaseStockAfterDecline' } },
      { station: 'ReleaseStock', etat: 'ReleaseStockAfterDecline' },
    ],
    fin: 'ECHEC',
    erreur: 'PaymentDeclined',
  },
  {
    id: 'expedition',
    titre: 'Shipping failed',
    commande: 'ORD-1003',
    etapes: [
      ...tronc,
      { station: 'CreateShipment', etat: 'CreateShipment', refus: { choix: 'CheckShipment', vers: 'VoidPayment' } },
      { station: 'VoidPayment', etat: 'VoidPayment' },
      { station: 'ReleaseStock', etat: 'ReleaseStockAfterShippingFailure' },
    ],
    fin: 'ECHEC',
    erreur: 'ShippingFailed',
  },
];

export function positionDe(cle) {
  return STATIONS[cle] ?? FINS[cle];
}

/** Découpe un scénario en trames ; `duree` est le temps d’affichage de chaque trame en millisecondes. */
export function construireTrames(scenario) {
  const trames = [{ type: 'depart', station: scenario.etapes[0].station, duree: 600 }];
  scenario.etapes.forEach((etape, index) => {
    trames.push({ type: 'entree', ...etape, visite: index + 1, duree: 1000 });
    trames.push({ type: 'sortie', ...etape, visite: index + 1, duree: 700 });
  });
  trames.push({ type: 'fin', station: scenario.fin, duree: 2900 });
  trames.push({ type: 'reset', station: scenario.fin, duree: 650 });
  return trames;
}

/** Empreinte déterministe (FNV-1a 32 bits) qui illustre les hashes d’entrée et de sortie. */
export function empreinte(texte) {
  let hash = 0x811c9dc5;
  for (const caractere of texte) {
    hash ^= caractere.codePointAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0').slice(0, 6);
}

/** Rejoue les trames jusqu’à `index` pour obtenir l’état de la scène et du journal. */
export function etatScene(scenario, trames, index) {
  const statuts = {};
  const parcourus = new Set();
  const lignes = [];
  let precedente = null;
  let revision = 0;
  let refus = false;
  let ecoule = 0;

  trames.slice(0, index + 1).forEach((trame, position) => {
    const t = `+${(ecoule / 1000).toFixed(1).padStart(4, '0')}s`;
    const station = STATIONS[trame.station];
    const ajouter = (tag, texte, ton) => lignes.push({ id: `${scenario.id}-${position}-${lignes.length}`, t, tag, texte, ton });

    if (trame.type === 'depart') {
      ajouter('camel-k', `POST /api/executions ${scenario.commande}`);
    } else if (trame.type === 'entree') {
      if (precedente) parcourus.add(`${precedente}>${trame.station}`);
      precedente = trame.station;
      statuts[trame.station] = 'actif';
      ajouter('rabbitmq', `asl.commands ▸ ${station.fn}`, station.compensation ? 'compensation' : undefined);
    } else if (trame.type === 'sortie') {
      revision += 1;
      refus ||= Boolean(trame.refus);
      statuts[trame.station] = trame.refus ? 'refuse' : station.compensation ? 'compense' : 'fait';
      const entree = empreinte(`${scenario.commande}:${trame.etat}:in`);
      const sortie = empreinte(`${scenario.commande}:${trame.etat}:out`);
      ajouter('redis', `HSET step:${trame.visite} in=${entree} out=${sortie}`);
      if (trame.refus) ajouter('camel-k', `Choice ${trame.refus.choix} → ${trame.refus.vers}`, 'alerte');
    } else if (trame.type === 'fin') {
      parcourus.add(`${precedente}>${scenario.fin}`);
      const ok = scenario.fin === 'SUCCES';
      const detail = ok ? '' : ` · ${scenario.erreur}`;
      ajouter('camel-k', `${FINS[scenario.fin].statut} ${scenario.commande}${detail} · rev ${revision}`, ok ? 'succes' : 'alerte');
    }
    ecoule += trame.duree;
  });

  const courante = trames[index];
  return {
    courante,
    statuts,
    parcourus,
    revision,
    refus,
    lignes: lignes.slice(-9),
    payload: { ...positionDe(courante.station), visible: !['depart', 'reset'].includes(courante.type) },
    termine: courante.type === 'fin' ? scenario.fin : null,
  };
}
