import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutDefinition } from '../app/ui/src/components/graph/layout.js';
import orders from '../examples/orders.asl.json' with { type: 'json' };

const inside = (node, box) => Math.abs(node.x - box.x) + node.width / 2 <= box.width / 2 + 0.5
  && Math.abs(node.y - box.y) + node.height / 2 <= box.height / 2 + 0.5;
const touches = (node, box) => Math.abs(node.x - box.x) < (node.width + box.width) / 2
  && Math.abs(node.y - box.y) < (node.height + box.height) / 2;

test('draws every order state, including both compensation paths and all terminal states', () => {
  const graph = layoutDefinition(orders);
  const processor = orders.States.ReserveItems.ItemProcessor.States;
  const branches = orders.States.Finalize.Branches.flatMap(branch => Object.keys(branch.States));
  assert.deepEqual(new Set(graph.nodes.map(n => n.name)),
    new Set([...Object.keys(orders.States), ...Object.keys(processor), ...branches]));
  const targets = name => graph.edges.filter(edge => edge.from === name).map(edge => [edge.label, edge.to]);
  assert.deepEqual(targets('CheckPayment'), [['Rule 1', 'CreateShipment'], ['Default', 'ReleaseStockAfterDecline']]);
  assert.deepEqual(targets('CheckShipment'), [['Rule 1', 'Finalize'], ['Default', 'VoidPayment']]);
  assert.deepEqual(targets('VoidPayment'), [['Next', 'ReleaseStockAfterShippingFailure']]);
  assert.deepEqual(targets('ReserveItems'), [['Each item', 'ReserveItem'], ['Next', 'AuthorizePayment']]);
  assert.deepEqual(targets('CheckItemStock'), [['Rule 1', 'ItemReserved'], ['Default', 'OutOfStock']]);
  assert.deepEqual(targets('ItemReserved'), [['Next', 'ReserveItems results']]);
  assert.deepEqual(targets('OutOfStock'), []);
  assert.deepEqual(targets('Finalize'), [['Branch 1', 'NotifyCustomer'], ['Branch 2', 'PublishConfirmation']]);
  assert.deepEqual(targets('PublishConfirmation'), [['Next', 'Finalize results']]);
});

test('draws Parallel branches and the Map item processor as containers that only hold their own states', () => {
  const graph = layoutDefinition(orders);
  const node = name => graph.nodes.find(n => n.name === name) ?? graph.joins.find(n => n.label === name);
  const members = {
    ReserveItems: ['ReserveItems', 'ReserveItem', 'CheckItemStock', 'ItemReserved', 'OutOfStock', 'Collect results'],
    'Each item': ['ReserveItem', 'CheckItemStock', 'ItemReserved', 'OutOfStock'],
    Finalize: ['Finalize', 'NotifyCustomer', 'PublishConfirmation', 'Join branches'],
    'Branch 1': ['NotifyCustomer'],
    'Branch 2': ['PublishConfirmation'],
  };
  assert.deepEqual(graph.clusters.map(c => c.label).sort(), Object.keys(members).sort());
  assert.deepEqual(graph.joins.map(j => [j.owner, j.label]), [['ReserveItems', 'Collect results'], ['Finalize', 'Join branches']]);
  const everything = [...graph.nodes, ...graph.joins];
  for (const cluster of graph.clusters) {
    const expected = members[cluster.label];
    for (const item of everything) {
      const name = item.name ?? item.label;
      if (expected.includes(name)) assert.ok(inside(item, cluster), `${name} inside ${cluster.label}`);
      else assert.ok(!touches(item, cluster), `${name} must not overlap ${cluster.label}`);
    }
  }
  assert.ok(node('ReserveItems').y < node('ReserveItem').y && node('ItemReserved').y < node('Collect results').y);
});

test('preserves cycles, repeated targets and disconnected states', () => {
  const graph = layoutDefinition(JSON.parse(`{"StartAt":"__proto__","States":{
    "__proto__":{"Type":"Choice","Choices":[{"Next":"__proto__"},{"Next":"Done"}],"Default":"Done"},
    "Done":{"Type":"Succeed"},"Disconnected":{"Type":"Pass","End":true}}}`));
  assert.equal(graph.nodes.length, 3);
  assert.equal(graph.edges.length, 3);
  assert.ok(graph.edges.every(edge => edge.points.length > 1 && edge.points.every(p => Number.isFinite(p.x) && Number.isFinite(p.y))));
});

test('reports broken transitions and unsupported graph constructs instead of inventing nodes', () => {
  const graph = state => layoutDefinition({ StartAt: 'A', States: { A: state } });
  assert.throws(() => graph({ Type: 'Pass', Next: 'Missing' }), /existing state/);
  assert.throws(() => graph({ Type: 'Choice', Choices: [], Default: 'Missing' }), /Default/);
  assert.throws(() => graph({ Type: 'Wait', Seconds: 1, End: true }), /unsupported/i);
  assert.throws(() => graph({ Type: 'Parallel', End: true }), /Branches/);
  assert.throws(() => graph({ Type: 'Map', End: true }), /exactly one of ItemProcessor or Iterator/);
  const branch = states => ({ Type: 'Parallel', End: true, Branches: [{ StartAt: 'B', States: states }] });
  assert.throws(() => graph(branch({ B: { Type: 'Pass', Next: 'A' } })), /existing state in A\[0\]/);
  assert.throws(() => graph(branch({ A: { Type: 'Pass', End: true }, B: { Type: 'Pass', End: true } })), /unique/);
});
