import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTIONS } from '../functions/commandes/actions.mjs';
import { preparerOperation } from '../functions/commandes/logic.mjs';

test('registration prepares an order and its first event', () => {
  const prepared = preparerOperation({
    commandeId: 'ORD-1',
    client: { courriel: 'camille@example.test' },
  }, 'orders:register');
  assert.deepEqual(prepared.result, { saved: true, reference: 'CMD-ORD-1' });
  assert.equal(prepared.document.statut, 'RECUE');
  assert.equal(prepared.document.commandeId, 'ORD-1');
  assert.equal(prepared.event.type, 'commande.recue');
});

test('the ASL resource selects the action instead of a payload operation field', () => {
  const prepared = preparerOperation({
    operation: 'annuler-paiement',
    commandeId: 'ORD-1',
  }, 'orders:register');
  assert.deepEqual(prepared.result, { saved: true, reference: 'CMD-ORD-1' });
});

test('business steps and compensation produce the expected results', () => {
  const stock = preparerOperation({ commandeId: 'ORD-2', stockDisponible: true }, 'orders:reserve-stock');
  assert.deepEqual(stock.result, { reserved: true, reservationId: 'RES-ORD-2' });
  assert.equal(stock.document.stockReserve, true);

  const refund = preparerOperation({ commandeId: 'ORD-2' }, 'orders:void-payment');
  assert.deepEqual(refund.result, { cancelled: true });
  assert.equal(refund.document.paiementAnnule, true);

  const denied = preparerOperation({ commandeId: 'ORD-3', approved: false }, 'orders:authorize-payment');
  assert.equal(denied.result.approved, false);
  assert.equal(denied.event, null);
});

test('publishing prepares a stable order event', () => {
  const prepared = preparerOperation({
    commandeId: 'ORD-1',
    reference: 'CMD-ORD-1',
    idempotencyKey: 'exec-1:visit-2',
  }, 'orders:publish-confirmation');
  assert.deepEqual(prepared.result, { confirmed: true, eventId: 'exec-1:visit-2' });
  assert.equal(prepared.event.type, 'commande.confirmee');
  assert.equal(prepared.document, null);
});

test('rejects invalid operations and identifiers', () => {
  assert.throws(() => preparerOperation({ commandeId: 'ORD-1' }, 'orders:delete'), /UnsupportedAction/);
  assert.throws(() => preparerOperation({}, 'orders:register'), /CommandeIdRequired/);
  assert.throws(() => preparerOperation({ commandeId: 'ORD-1' }, 'orders:notify-customer'), /CourrielRequired/);
});

test('exposes one distinct Knative target for every supported action', () => {
  assert.equal(ACTIONS.length, 10);
  assert.equal(new Set(ACTIONS.map(action => action.resource)).size, ACTIONS.length);
  assert.equal(new Set(ACTIONS.map(action => action.functionName)).size, ACTIONS.length);
  assert.equal(new Set(ACTIONS.map(action => action.queueName)).size, ACTIONS.length);
});
