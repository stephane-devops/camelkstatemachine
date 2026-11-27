export const ACTIONS = [
  { service: 'orders', action: 'register', operation: 'enregistrer' },
  { service: 'orders', action: 'assess-risk', operation: 'evaluer-risque' },
  { service: 'orders', action: 'manual-review', operation: 'revue-manuelle' },
  { service: 'orders', action: 'reserve-stock', operation: 'reserver-stock' },
  { service: 'orders', action: 'authorize-payment', operation: 'autoriser-paiement' },
  { service: 'orders', action: 'release-stock', operation: 'liberer-stock' },
  { service: 'orders', action: 'create-shipment', operation: 'creer-expedition' },
  { service: 'orders', action: 'void-payment', operation: 'annuler-paiement' },
  { service: 'orders', action: 'notify-customer', operation: 'notifier-client' },
  { service: 'orders', action: 'publish-confirmation', operation: 'publier' },
].map(definition => ({
  ...definition,
  resource: `${definition.service}:${definition.action}`,
  functionName: `${definition.service}-${definition.action}`,
  queueName: `asl.fn.${definition.service}.${definition.action}`,
}));
