import { useEffect, useState } from 'react';
import definitionExemple from '../../../examples/orders.asl.json';
import icone from './assets/icone.svg';
import { Landing } from './components/landing/Landing.jsx';
import { StateMachineGraph } from './components/graph/StateMachineGraph.jsx';
import { GraphPlaceholder } from './components/graph/DetachedGraph.jsx';
import { ExecutionLog } from './components/log/ExecutionLog.jsx';
import { StateHistory } from './components/log/StateHistory.jsx';
import { ORDER_SCENARIOS } from './orderScenarios.js';

export function App() {
  const [definition, setDefinition] = useState(JSON.stringify(definitionExemple, null, 2));
  const [input, setInput] = useState(JSON.stringify(ORDER_SCENARIOS[0].input, null, 2));
  const [scenarioId, setScenarioId] = useState(ORDER_SCENARIOS[0].id);
  const [executionId, setExecutionId] = useState('');
  const [execution, setExecution] = useState(null);
  const [executions, setExecutions] = useState([]);
  const [executionListError, setExecutionListError] = useState('');
  const [erreur, setErreur] = useState('');
  const [busy, setBusy] = useState(false);
  const [landing, setLanding] = useState(true);
  const [live, setLive] = useState(false);
  const [detached, setDetached] = useState(false);
  const [graphReady, setGraphReady] = useState(0);
  const status = execution?.execution?.status ?? 'Idle';
  const scenario = ORDER_SCENARIOS.find(item => item.id === scenarioId);

  function choisirScenario(id) {
    setScenarioId(id);
    const choice = ORDER_SCENARIOS.find(item => item.id === id);
    if (choice) setInput(JSON.stringify(choice.input, null, 2));
  }

  async function chargerExecutions() {
    try {
      setExecutions(await window.atelier.api('/api/executions'));
      setExecutionListError('');
    } catch (error) {
      setExecutionListError(error.message);
    }
  }

  useEffect(() => {
    let active = true;
    window.atelier.api('/api/executions').then(result => {
      if (active) {
        setExecutions(result);
        setExecutionListError('');
      }
    }).catch(error => {
      if (active) setExecutionListError(error.message);
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!executionId || ['SUCCEEDED', 'FAILED', 'ABORTED'].includes(status)) return undefined;
    let active = true;
    let timer;
    async function poll() {
      try {
        const result = await window.atelier.api(`/api/executions/${encodeURIComponent(executionId)}`);
        if (active) acceptUpdate(result);
      } catch (error) {
        if (active) setErreur(error.message);
      }
      if (active) timer = setTimeout(poll, 500);
    }
    timer = setTimeout(poll, 500);
    return () => { active = false; clearTimeout(timer); };
  }, [executionId, status]);

  // Detached diagram: relay the graph inputs to its window, and its Definition/Execution choice back here.
  useEffect(() => {
    const unsubscribe = [
      window.atelier.onGraphSync(message => {
        if (message?.type === 'ready') {
          setDetached(true);
          setGraphReady(count => count + 1);
        }
        else if (message?.type === 'source') setLive(Boolean(message.live));
      }),
      window.atelier.onGraphAttached(() => setDetached(false)),
    ];
    return () => unsubscribe.forEach(f => f());
  }, []);
  useEffect(() => {
    if (detached) window.atelier.syncGraph({ type: 'state', draft: definition, execution, live });
  }, [detached, graphReady, definition, execution, live]);

  async function detacher() {
    setDetached(true);
    try {
      await window.atelier.detachGraph();
    } catch (error) {
      setDetached(false);
      setErreur(error.message);
    }
  }

  function acceptUpdate(result) {
    setExecution(previous => previous?.execution.id === result.execution.id
      && previous.execution.revision <= result.execution.revision ? result : previous);
  }

  async function lancer() {
    setErreur('');
    setBusy(true);
    try {
      const body = await window.atelier.api('/api/executions', {
        method: 'POST',
        body: JSON.stringify({ definition: JSON.parse(definition), input: JSON.parse(input) }),
      });
      setExecutionId(body.executionId ?? body.execution?.id);
      setExecution(body);
      setLive(true);
      await chargerExecutions();
    } catch (error) {
      setErreur(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function actualiser() {
    if (!executionId) return;
    try {
      acceptUpdate(await window.atelier.api(`/api/executions/${encodeURIComponent(executionId)}`));
      setErreur('');
    } catch (error) {
      setErreur(error.message);
    }
  }

  async function ouvrirExecution(id) {
    try {
      const result = await window.atelier.api(`/api/executions/${encodeURIComponent(id)}`);
      setExecutionId(id);
      setExecution(result);
      setLive(true);
      setErreur('');
    } catch (error) {
      setExecutionListError(error.message);
    }
  }

  return (
    <div className="shell">
      <Landing ouvert={landing} onFermer={() => setLanding(false)} />
      <header>
        <div className="titre">
          <button type="button" id="ouvrir-landing" aria-label="Open welcome screen" title="Open welcome screen" onClick={() => setLanding(true)}>
            <img src={icone} alt="" width="52" height="52" />
          </button>
          <div>
            <div className="eyebrow">ORCHESTRATION STUDIO</div>
            <h1>Camel K <span>State Machine</span></h1>
            <p>Edit the ASL definition, explore its branches and follow an execution through the graph.</p>
          </div>
        </div>
        <div className="status"><i /> kind · RabbitMQ · Redis · Knative</div>
      </header>
      <main>
        <section className="editor">
          <label htmlFor="definition">ASL definition</label>
          <textarea id="definition" spellCheck="false" value={definition} onChange={event => { setDefinition(event.target.value); setLive(false); }} />
          <div className="run-scenario">
            <label htmlFor="run-scenario">Run scenario</label>
            <select id="run-scenario" value={scenarioId} onChange={event => choisirScenario(event.target.value)}
              aria-describedby="scenario-help scenario-preview">
              {ORDER_SCENARIOS.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
              <option value="custom">Custom JSON input</option>
            </select>
            <p id="scenario-help">Order workflow presets replace the JSON input only. Your ASL definition is unchanged.</p>
            <div id="scenario-preview">
              {scenario ? (
                <>
                  <p>{scenario.description}</p>
                  <p className="scenario-path"><b>Key states in the example:</b> {scenario.path.join(' → ')}</p>
                  <p className={`scenario-outcome ${scenario.status.toLowerCase()}`}>Expected: {scenario.status}{scenario.error && ` · ${scenario.error}`}</p>
                </>
              ) : <p>Custom input. The selected machine and its conditions determine the path.</p>}
            </div>
          </div>
          <label htmlFor="input">JSON input</label>
          <textarea id="input" className="input" spellCheck="false" value={input} onChange={event => { setInput(event.target.value); setScenarioId('custom'); }} />
          <button type="button" disabled={busy} onClick={lancer}>{busy ? 'Starting…' : 'Start execution'}</button>
          {erreur && <pre role="alert" className="error">{erreur}</pre>}
        </section>
        {detached
          ? <GraphPlaceholder onShow={() => void window.atelier.detachGraph()} onAttach={() => void window.atelier.attachGraph()} />
          : <StateMachineGraph draft={definition} execution={execution} live={live} onSourceChange={setLive} onDetach={detacher} />}
        <ExecutionLog events={execution?.events ?? []} status={status} />
        <section className="execution">
          <div className="section-title">
            <div><span className="eyebrow">EXECUTION LIST</span><h2>Recent runs</h2></div>
            <button type="button" className="secondary" onClick={chargerExecutions}>Refresh list</button>
          </div>
          {executionListError && <p role="alert" className="error">{executionListError}</p>}
          <div className="execution-list" aria-label="Recent executions">
            {executions.map(item => (
              <button type="button" key={item.id} className={`execution-item${item.id === executionId ? ' selected' : ''}`}
                aria-pressed={item.id === executionId} onClick={() => void ouvrirExecution(item.id)}>
                <strong>{item.currentState ?? item.id}</strong>
                <span className={`execution-status ${item.status?.toLowerCase()}`}>{item.status}</span>
                <small>{item.id} · {item.startedAt ? new Date(Number(item.startedAt)).toLocaleString() : `revision ${item.revision}`}</small>
              </button>
            ))}
            {!executions.length && !executionListError && <p className="empty">No executions yet.</p>}
          </div>
          <div className="section-title">
            <div><span className="eyebrow">EXECUTION DETAILS</span><h2>{status}</h2></div>
            <button type="button" className="secondary" disabled={!executionId} onClick={actualiser}>Refresh</button>
          </div>
          {executionId && <p className="execution-id">{executionId}</p>}
          {execution ? (
            <>
              <label>Execution payload</label>
              <pre>{JSON.stringify(execution.payload ?? { ...execution, events: undefined }, null, 2)}</pre>
              <label>State history</label>
              <StateHistory history={execution.history ?? execution.payload?.history ?? []} events={execution.events ?? []} />
            </>
          ) : <p className="empty">Start an execution to see its payload, state history and input/output hashes.</p>}
        </section>
      </main>
      <footer>Messages are delivered at least once. Task handlers use idempotency keys to avoid repeating side effects.</footer>
    </div>
  );
}
