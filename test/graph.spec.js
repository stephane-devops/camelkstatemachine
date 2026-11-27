import { test, expect, _electron } from '@playwright/test';

test('edits the diagram and keeps the execution trace on its immutable definition', async () => {
  const app = await _electron.launch({ args: ['.'] });
  try {
    // Stub the same IPC boundary the renderer uses; do not start a workflow on a developer's cluster.
    await app.evaluate(({ ipcMain }) => {
      let snapshot;
      ipcMain.removeHandler('api:request');
      ipcMain.handle('api:request', (_event, path, options = {}) => {
        if (options.method === 'POST') {
          const { definition } = JSON.parse(options.body);
          snapshot = { definition, execution: { id: 'test', revision: 1, status: 'WAITING_TASK', currentState: 'Work' }, history: [],
            events: [
              { type: 'ExecutionStarted', source: 'camel-k', state: 'Work', timestamp: 1000, revision: 0 },
              { type: 'TaskStateEntered', source: 'camel-k', state: 'Work', resource: 'orders:register', timestamp: 1010, revision: 1 },
              { type: 'TaskSubmitted', source: 'rabbitmq', state: 'Work', queue: 'asl.fn.orders.register', timestamp: 1020, revision: 1 }] };
        } else if (path === '/api/executions') {
          return [];
        } else {
          snapshot = { ...snapshot, execution: { ...snapshot.execution, revision: 2, status: 'FAILED' },
            history: [{ state: 'Work', status: 'FAILED', visitId: 'v1' }],
            events: [...snapshot.events,
              { type: 'TaskStarted', source: 'knative', state: 'Work', function: 'order-register', timestamp: 1200, revision: 2 },
              { type: 'TaskFailed', source: 'knative', state: 'Work', resource: 'orders:register', error: 'Orders.Rejected', timestamp: 1450, revision: 2 },
              { type: 'ExecutionFailed', source: 'camel-k', state: 'Work', error: 'Orders.Rejected', timestamp: 1460, revision: 2 }] };
        }
        return snapshot;
      });
    });
    const page = await app.firstWindow();
    await page.getByRole('button', { name: 'Open studio' }).click();
    const node = name => page.locator('.state-node').getByText(name, { exact: true });
    await node('CheckPayment').click();
    await expect(page.locator('.state-inspector')).toContainText('ReleaseStockAfterDecline');

    // The diagram is a camera over the SVG: drag pans, the wheel zooms, a drag ending on a state does not select it.
    const svg = page.locator('.graph-canvas svg');
    const viewBox = () => svg.getAttribute('viewBox');
    const box = await svg.boundingBox();
    const before = await viewBox();
    await page.mouse.move(box.x + 12, box.y + 12);
    await page.mouse.down();
    await page.mouse.move(box.x + 140, box.y + 90, { steps: 6 });
    await page.mouse.up();
    expect(await viewBox()).not.toBe(before);
    const start = await node('ValidateOrder').boundingBox();
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(start.x + start.width / 2 + 80, start.y + 60, { steps: 6 });
    await page.mouse.up();
    await expect(page.locator('.state-inspector strong')).toHaveText('CheckPayment');
    const zoom = await page.locator('.graph-zoom').textContent();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -400);
    await expect(page.locator('.graph-zoom')).not.toHaveText(zoom);
    const editor = page.getByLabel('ASL definition', { exact: true });
    await editor.fill('{');
    await expect(page.getByText('Cannot draw this definition:', { exact: false })).toBeVisible();
    await expect(page.locator('.state-node')).toHaveCount(0);
    await editor.fill(JSON.stringify({ StartAt: 'Work', States: { Work: { Type: 'Task', Resource: 'orders:register',
      Parameters: { Payload: {} }, Next: 'Done' }, Done: { Type: 'Succeed' } } }));
    await expect(page.locator('.state-node')).toHaveCount(2);
    await page.getByRole('button', { name: 'Start execution' }).click();
    await expect(page.getByRole('button', { name: /Work: Start · Task · WAITING_TASK/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Work: Start · Task · FAILED/ })).toBeVisible();
    const log = page.getByRole('list', { name: 'Execution history events' });
    await expect(log.getByRole('listitem')).toHaveCount(6);
    await expect(log.getByRole('listitem').nth(2)).toContainText('+00.0srabbitmqTaskSubmitted asl.fn.orders.register');
    await expect(log.getByRole('listitem').last()).toContainText('ExecutionFailed Work · Orders.Rejected');
    await expect(page.locator('.event-log-entete')).toContainText('6 events · FAILED');
    await editor.fill('{"StartAt":"Other","States":{"Other":{"Type":"Pass","End":true}}}');
    await expect(node('Other')).toBeVisible();
    await page.getByRole('button', { name: 'Execution', exact: true }).click();
    await expect(node('Other')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Work: Start · Task · FAILED/ })).toBeVisible();

    // Detached diagram: the studio relays its state, and the window's source switch drives the studio.
    const opened = app.waitForEvent('window');
    await page.getByRole('button', { name: 'Detach ⧉' }).click();
    const graphWindow = await opened;
    await expect(graphWindow.getByRole('button', { name: /Work: Start · Task · FAILED/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Diagram in a separate window' })).toBeVisible();
    await expect(page.locator('.graph-canvas')).toHaveCount(0);
    await graphWindow.getByRole('button', { name: 'Definition', exact: true }).click();
    await expect(graphWindow.locator('.state-node').getByText('Other', { exact: true })).toBeVisible();
    await editor.fill('{"StartAt":"Renamed","States":{"Renamed":{"Type":"Pass","End":true}}}');
    await expect(graphWindow.locator('.state-node').getByText('Renamed', { exact: true })).toBeVisible();
    const closed = graphWindow.waitForEvent('close');
    await graphWindow.getByRole('button', { name: 'Attach to studio' }).click();
    await closed;
    await expect(node('Renamed')).toBeVisible();
  } finally {
    await app.close();
  }
});

test('shows Parallel branches and Map iterations running at the same time', async () => {
  const app = await _electron.launch({ args: ['.'] });
  try {
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('api:request');
      ipcMain.handle('api:request', (_event, path, options = {}) => {
        if (path === '/api/executions' && options.method !== 'POST') return [];
        const { definition } = JSON.parse(options.body ?? '{"definition":null}');
        globalThis.parallelDefinition ??= definition;
        return { definition: globalThis.parallelDefinition,
          execution: { id: 'parallel', revision: 7, status: 'RUNNING', currentState: 'Fulfil', activeStates: [
            { state: 'Fulfil', status: 'WAITING_CHILDREN', thread: 't0' },
            { state: 'Lines', status: 'WAITING_CHILDREN', thread: 't1', path: 'Fulfil[0]' },
            { state: 'Reserve', status: 'WAITING_TASK', thread: 't3', path: 'Fulfil[0]/Lines[0]' },
            { state: 'Reserve', status: 'WAITING_TASK', thread: 't4', path: 'Fulfil[0]/Lines[1]' },
            { state: 'Notify', status: 'WAITING_TASK', thread: 't2', path: 'Fulfil[1]' }] },
          history: [{ state: 'Prepare', status: 'SUCCEEDED', visitId: 'v0', input: { order: 7 }, result: { order: 7 }, output: { order: 7, prepared: true }, inputHash: 'aaaaaaaaaaaaaaaa', outputHash: 'bbbbbbbbbbbbbbbb' }, { state: 'Label', status: 'SUCCEEDED', visitId: 'v1', path: 'Fulfil[1]' }],
          events: [
            { type: 'TaskSubmitted', source: 'camel-k', state: 'Notify', queue: 'q.notify', path: 'Fulfil[1]', timestamp: 995, revision: 0 },
            { type: 'TaskStarted', source: 'knative', state: 'Notify', resource: 'orders:notify-customer', function: 'orders-notify', path: 'Fulfil[1]', timestamp: 996, revision: 0 },
            { type: 'ParallelStateStarted', source: 'camel-k', state: 'Fulfil', branches: 2, timestamp: 1000, revision: 1 },
            { type: 'MapStateStarted', source: 'camel-k', state: 'Lines', length: 2, path: 'Fulfil[0]', timestamp: 1010, revision: 2 },
            { type: 'MapIterationStarted', source: 'camel-k', state: 'Lines', index: 1, path: 'Fulfil[0]', timestamp: 1020, revision: 3 },
            { type: 'TaskStateEntered', source: 'camel-k', state: 'Reserve', resource: 'orders:reserve-stock', path: 'Fulfil[0]/Lines[1]', timestamp: 1030, revision: 4 }] };
      });
    });
    const page = await app.firstWindow();
    await page.getByRole('button', { name: 'Open studio' }).click();
    await page.getByLabel('ASL definition', { exact: true }).fill(JSON.stringify({ StartAt: 'Prepare', States: {
      Prepare: { Type: 'Pass', Next: 'Fulfil' },
      Fulfil: { Type: 'Parallel', End: true, Branches: [
        { StartAt: 'Lines', States: { Lines: { Type: 'Map', ItemsPath: '$.items', End: true, ItemProcessor: { StartAt: 'Reserve',
          States: { Reserve: { Type: 'Task', Resource: 'orders:reserve-stock', Parameters: { Payload: {} }, End: true } } } } } },
        { StartAt: 'Label', States: { Label: { Type: 'Pass', Next: 'Notify' },
          Notify: { Type: 'Task', Resource: 'orders:notify-customer', Parameters: { Payload: {} }, End: true } } }] } } }));
    await expect(page.locator('.state-cluster')).toHaveCount(5);
    await expect(page.locator('.join-node > text')).toHaveText(['Join branches', 'Collect results']);
    await expect(page.locator('.cluster-label')).toHaveText(['Branch 1', 'Branch 2', 'Each item']);
    await page.getByRole('button', { name: 'Start execution' }).click();

    await expect(page.getByRole('button', { name: 'Reserve: Task · End · WAITING_TASK ×2' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Notify: Task · End · WAITING_TASK' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Fulfil: Parallel · End · RUNNING' })).toHaveAttribute('data-status', 'WAITING_CHILDREN');
    await expect(page.getByRole('button', { name: 'Label: Pass · SUCCEEDED' })).toBeVisible();
    await expect(page.locator('.graph-tools')).toContainText('4 active');
    const log = page.getByRole('list', { name: 'Execution history events' });
    await expect(log.getByRole('listitem').nth(2)).toContainText('ParallelStateStarted Fulfil · 2 branches');
    await expect(log.getByRole('listitem').nth(4)).toContainText('MapIterationStarted Lines[1] · in Fulfil[0]');
    await expect(log.getByRole('listitem').nth(5)).toContainText('Reserve · orders:reserve-stock · in Fulfil[0]/Lines[1]');
    const steps = page.locator('.history details');
    await expect(steps.nth(1)).toContainText('Label in Fulfil[1]');
    await expect(steps.nth(0).locator('.step-body')).toBeHidden();
    await steps.nth(0).locator('summary').click();
    await expect(steps.nth(0).locator('.step-body')).toContainText('"prepared": true');
    await expect(steps.nth(0).locator('.step-body')).toContainText('"order": 7');
  } finally {
    await app.close();
  }
});

test('lists recent executions and opens a selected historical run', async () => {
  const app = await _electron.launch({ args: ['.'] });
  try {
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('api:request');
      ipcMain.handle('api:request', (_event, path) => {
        if (path === '/api/executions') {
          return [{ id: 'older-run', status: 'SUCCEEDED', revision: 3, currentState: 'Ready', startedAt: 1795800000000 }];
        }
        return {
          definition: { StartAt: 'Ready', States: { Ready: { Type: 'Pass', End: true } } },
          execution: { id: 'older-run', status: 'SUCCEEDED', revision: 3, currentState: 'Ready' },
          history: [{ state: 'Ready', status: 'SUCCEEDED', visitId: 'v1', input: { orderId: 'old-1' },
            result: { orderId: 'old-1' }, output: { orderId: 'old-1' } }],
          events: [],
        };
      });
    });
    const page = await app.firstWindow();
    await page.getByRole('button', { name: 'Open studio' }).click();
    await page.getByRole('button', { name: /Ready.*SUCCEEDED/ }).click();
    await expect(page.locator('.execution-id')).toHaveText('older-run');
    await expect(page.locator('.execution').getByRole('heading', { name: 'SUCCEEDED' })).toBeVisible();
    await page.locator('.history summary').click();
    await expect(page.locator('.step-body')).toContainText('old-1');
  } finally {
    await app.close();
  }
});

test('prepares distinct order scenarios without replacing ASL or starting until requested', async () => {
  const app = await _electron.launch({ args: ['.'] });
  try {
    await app.evaluate(({ ipcMain }) => {
      globalThis.scenarioRequests = [];
      ipcMain.removeHandler('api:request');
      ipcMain.handle('api:request', (_event, _path, options = {}) => {
        if (options.method !== 'POST') return [];
        const request = JSON.parse(options.body);
        globalThis.scenarioRequests.push(request);
        return { definition: request.definition, data: request.input, history: [], events: [],
          execution: { id: `scenario-${globalThis.scenarioRequests.length}`, revision: 1, status: 'SUCCEEDED',
            currentState: request.definition.StartAt } };
      });
    });
    const page = await app.firstWindow();
    await page.getByRole('button', { name: 'Open studio' }).click();
    const editor = page.getByLabel('ASL definition', { exact: true });
    const definition = JSON.parse(await editor.inputValue());
    definition.Comment = 'Keep my draft when selecting an input scenario.';
    await editor.fill(JSON.stringify(definition, null, 2));
    const input = page.getByLabel('JSON input', { exact: true });
    const select = page.getByLabel('Run scenario', { exact: true });
    const cases = [
      ['shipping-failed', { shippingAvailable: false, paymentApproved: true }, 'VoidPayment'],
      ['review-rejected', { riskCode: 'ELEVÉ', manualReviewApproved: false, shippingAvailable: true }, 'RiskRejected'],
      ['review-approved', { riskCode: 'ELEVÉ', manualReviewApproved: true }, 'ManualReview'],
      ['out-of-stock', { stockAvailable: false, riskCode: 'FAIBLE' }, 'OutOfStock'],
      ['payment-declined', { paymentApproved: false, stockAvailable: true }, 'ReleaseStockAfterDecline'],
      ['success', { paymentApproved: true, shippingAvailable: true, stockAvailable: true, riskCode: 'FAIBLE' }, 'Finalize'],
      ['invalid-order', {}, 'InvalidOrder'],
    ];
    for (const [index, [id, expected, state]] of cases.entries()) {
      await select.selectOption(id);
      const payload = JSON.parse(await input.inputValue());
      expect(payload).toMatchObject(expected);
      if (id === 'invalid-order') expect(payload).toEqual({});
      await expect(page.locator('#scenario-preview')).toContainText(state);
      expect(await app.evaluate(() => globalThis.scenarioRequests.length)).toBe(index);
      await page.getByRole('button', { name: 'Start execution' }).click();
      await expect.poll(() => app.evaluate(() => globalThis.scenarioRequests.length)).toBe(index + 1);
      const request = await app.evaluate(() => globalThis.scenarioRequests.at(-1));
      expect(request).toEqual({ definition, input: payload });
    }
    await input.fill('{"orderId":"MY-ORDER","items":[]}');
    await expect(select).toHaveValue('custom');
    await expect(page.locator('#scenario-preview')).not.toContainText('Expected:');
    await select.selectOption('custom');
    await expect(input).toHaveValue('{"orderId":"MY-ORDER","items":[]}');
    await expect(editor).toHaveValue(JSON.stringify(definition, null, 2));
  } finally {
    await app.close();
  }
});
