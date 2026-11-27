import { useEffect, useState } from 'react';
import { StateMachineGraph } from './StateMachineGraph.jsx';

/** Graph window: shows the state relayed by the studio window, which keeps polling the API. */
export function DetachedGraph() {
  const [state, setState] = useState(null);
  useEffect(() => {
    const unsubscribe = window.atelier.onGraphSync(message => {
      if (message?.type === 'state') setState(message);
    });
    window.atelier.syncGraph({ type: 'ready' });
    return unsubscribe;
  }, []);
  useEffect(() => {
    document.title = 'State machine · Camel K State Machine';
  }, []);

  return (
    <div className="shell detached-shell">
      {state ? (
        <StateMachineGraph draft={state.draft} execution={state.execution} live={state.live}
          onSourceChange={live => {
            setState(previous => ({ ...previous, live }));
            window.atelier.syncGraph({ type: 'source', live });
          }}
          onAttach={() => void window.atelier.attachGraph()} />
      ) : <p className="graph-hint" role="status">Waiting for the studio…</p>}
    </div>
  );
}

/** Placeholder left in the studio while the diagram is in its own window. */
export function GraphPlaceholder({ onShow, onAttach }) {
  return (
    <section className="machine graph-detached" aria-labelledby="graph-heading">
      <span className="eyebrow">STATE MACHINE</span>
      <h2 id="graph-heading">Diagram in a separate window</h2>
      <p>The window follows the definition and the executions started here. Close it or attach it to bring the diagram back.</p>
      <div>
        <button type="button" className="secondary" onClick={onShow}>Show window</button>
        <button type="button" className="secondary" onClick={onAttach}>Attach here</button>
      </div>
    </section>
  );
}
