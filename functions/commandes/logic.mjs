import { ACTIONS } from './actions.mjs';

export function preparerOperation(input, resource) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('Task payload must be a JSON object.');
  }
  const definition = ACTIONS.find(action => action.resource === resource);
  if (!definition) throw new Error('Function.UnsupportedAction');
  const { operation } = definition;
  const { commandeId } = input;
  if (typeof commandeId !== 'string' || !commandeId.trim()) {
    throw new Error('Function.CommandeIdRequired');
  }
  if (operation === 'enregistrer') {
    return {
      result: { saved: true, reference: `CMD-${commandeId}` },
      document: { commandeId, client: input.client ?? null, montant: input.montant ?? null, statut: 'RECUE' },
      event: { type: 'commande.recue', commandeId },
    };
  }
  if (operation === 'evaluer-risque') {
    const riskLevel = input.riskLevel === 'ELEVÉ' ? 'ELEVÉ' : 'FAIBLE';
    return { result: { riskLevel }, document: { riskLevel }, event: null };
  }
  if (operation === 'revue-manuelle') {
    const approved = input.approved === true;
    return {
      result: { approved },
      document: { revueManuelle: approved ? 'APPROUVEE' : 'REFUSEE' },
      event: { type: approved ? 'commande.revue-approuvee' : 'commande.revue-refusee', commandeId },
    };
  }
  if (operation === 'reserver-stock') {
    const reserved = input.stockDisponible === true;
    return {
      result: { reserved, reservationId: reserved ? `RES-${commandeId}` : null },
      document: { stockReserve: reserved, statut: reserved ? 'STOCK_RESERVE' : 'STOCK_INDISPONIBLE' },
      event: reserved ? { type: 'stock.reserve', commandeId } : null,
    };
  }
  if (operation === 'autoriser-paiement') {
    const approved = input.approved === true;
    return {
      result: { approved, autorisationId: approved ? `PAY-${commandeId}` : null },
      document: { paiementAutorise: approved, statut: approved ? 'PAYE' : 'PAIEMENT_REFUSE' },
      event: approved ? { type: 'paiement.autorise', commandeId } : null,
    };
  }
  if (operation === 'liberer-stock') {
    return {
      result: { released: true },
      document: { stockReserve: false, statut: 'STOCK_LIBERE' },
      event: { type: 'stock.libere', commandeId },
    };
  }
  if (operation === 'creer-expedition') {
    const created = input.available === true;
    return {
      result: { created, suivi: created ? `EXP-${commandeId}` : null },
      document: { expeditionCreee: created, statut: created ? 'EXPEDIEE' : 'EXPEDITION_INDISPONIBLE' },
      event: created ? { type: 'expedition.creee', commandeId } : null,
    };
  }
  if (operation === 'annuler-paiement') {
    return {
      result: { cancelled: true },
      document: { paiementAutorise: false, paiementAnnule: true, statut: 'PAIEMENT_ANNULE' },
      event: { type: 'paiement.annule', commandeId },
    };
  }
  if (operation === 'notifier-client') {
    if (typeof input.courriel !== 'string' || !input.courriel.includes('@')) {
      throw new Error('Function.CourrielRequired');
    }
    return {
      result: { notified: true },
      document: { clientNotifie: true },
      event: { type: 'client.notifie', commandeId, courriel: input.courriel },
    };
  }
  if (typeof input.reference !== 'string' || !input.reference) {
    throw new Error('Function.ReferenceRequired');
  }
  const event = {
    type: 'commande.confirmee',
    commandeId,
    reference: input.reference,
    eventId: input.idempotencyKey,
  };
  return {
    result: { confirmed: true, eventId: input.idempotencyKey },
    document: null,
    event,
  };
}
