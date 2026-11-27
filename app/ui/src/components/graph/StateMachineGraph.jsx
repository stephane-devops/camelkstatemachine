import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createCamera, MAX_SCALE, MIN_SCALE } from './camera.js';
import { layoutDefinition } from './layout.js';
import './graph.css';

const PAN_STEP = 60;
const TERMINAL = ['SUCCEEDED', 'FAILED', 'ABORTED'];
const STATUS_LABEL = { WAITING_CHILDREN: 'RUNNING' };

/** Running states by name; a Map state can have several iterations in the same inner state. */
function activeStates(execution) {
  const run = execution?.execution;
  const active = new Map();
  const entries = Array.isArray(run?.activeStates) ? run.activeStates
    : run?.currentState && !TERMINAL.includes(run.status) ? [{ state: run.currentState, status: run.status }] : [];
  for (const { state, status } of entries) {
    const entry = active.get(state) ?? { status, count: 0 };
    entry.count += 1;
    if (status !== 'WAITING_CHILDREN') entry.status = status;
    active.set(state, entry);
  }
  return active;
}

export function StateMachineGraph({ draft, execution, live, onSourceChange, onDetach, onAttach }) {
  // Live snapshots arrive as new objects on every poll: lay out again only when the definition really changes.
  const source = live ? JSON.stringify(execution?.definition ?? null) : draft;
  const preview = useMemo(() => {
    try {
      return { graph: layoutDefinition(JSON.parse(source)) };
    } catch (error) {
      return { error: error.message };
    }
  }, [source]);
  const [selected, setSelected] = useState(null);
  const [follow, setFollow] = useState(true);
  const [percent, setPercent] = useState(100);
  const camera = useMemo(() => createCamera({ onScale: scale => setPercent(Math.round(scale * 100)) }), []);
  const svgRef = useRef(null);
  const framedKey = useRef(null);
  const { graph } = preview;
  const active = live ? activeStates(execution) : new Map();
  const runStatus = execution?.execution?.status;
  const ended = live && TERMINAL.includes(runStatus) ? execution.execution.currentState : null;
  // Follow the innermost work in progress rather than the Parallel or Map waiting for it.
  const current = live ? [...active].find(([, entry]) => entry.status !== 'WAITING_CHILDREN')?.[0]
    ?? active.keys().next().value ?? ended : null;
  const following = live && follow;
  const visits = new Map((live ? execution?.history ?? [] : []).map(step => [step.state, step.status]));
  const statusOf = name => active.get(name)?.status ?? (name === ended ? runStatus : visits.get(name));
  const inspected = graph?.nodes.find(node => node.name === selected);
  const frameKey = graph ? `${live ? `run:${execution?.execution?.id}` : 'draft'}:${graph.start}` : null;

  useLayoutEffect(() => (graph ? camera.attach(svgRef.current) : undefined), [camera, Boolean(graph)]); // eslint-disable-line react-hooks/exhaustive-deps

  // A new run or definition is framed once; later snapshots of the same one keep the user's view.
  useLayoutEffect(() => {
    if (!graph) return;
    const fresh = frameKey !== framedKey.current;
    framedKey.current = frameKey;
    camera.setLayout(graph, fresh ? (following ? 'readable' : 'fit') : null);
  }, [camera, graph, frameKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (following && current) camera.focusNode(current);
  }, [camera, following, current, frameKey]);

  function onCanvasKey(event) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const step = event.shiftKey ? PAN_STEP * 4 : PAN_STEP;
    const moves = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
    if (moves[event.key]) camera.pan(...moves[event.key]);
    else if (event.key === '+' || event.key === '=') camera.zoom(1.25);
    else if (event.key === '-' || event.key === '_') camera.zoom(0.8);
    else if (event.key === '0') camera.fit();
    else return;
    event.preventDefault();
  }

  return (
    <section className={`machine${onAttach ? ' detached-window' : ''}`} aria-labelledby="graph-heading">
      <div className="section-title">
        <div><span className="eyebrow">{live ? 'EXECUTION SNAPSHOT' : 'ASL EDITOR'}</span><h2 id="graph-heading">State machine</h2></div>
        <div className="graph-switch">
          <button type="button" className="secondary" aria-pressed={!live} onClick={() => onSourceChange(false)}>Definition</button>
          <button type="button" className="secondary" aria-pressed={live} disabled={!execution?.definition} onClick={() => onSourceChange(true)}>Execution</button>
          {onDetach && <button type="button" className="secondary graph-window" title="Open the diagram in a separate window" onClick={onDetach}>Detach ⧉</button>}
          {onAttach && <button type="button" className="secondary graph-window" title="Close this window and show the diagram in the studio" onClick={onAttach}>Attach to studio</button>}
        </div>
      </div>
      {preview.error ? <p className="graph-error" role="status">Cannot draw this definition: {preview.error}</p> : (
        <>
          <div className="graph-tools">
            <span>{graph.nodes.length} states · {graph.edges.length} transitions{active.size > 1 ? ` · ${active.size} active` : ''}</span>
            <div>
              {live && <label className="graph-follow" title="Centre the diagram on the running state">
                <input type="checkbox" checked={follow} onChange={event => setFollow(event.target.checked)} /> Follow
              </label>}
              {current && <button type="button" className="secondary" onClick={() => {
                setSelected(current);
                camera.focusNode(current);
              }}>Find current</button>}
              <button type="button" className="secondary" onClick={() => camera.fit()}>Fit graph</button>
              <button type="button" className="secondary" aria-label="Zoom out" disabled={percent <= MIN_SCALE * 100} onClick={() => camera.zoom(0.8)}>−</button>
              <span aria-live="polite" className="graph-zoom">{percent}%</span>
              <button type="button" className="secondary" aria-label="Zoom in" disabled={percent >= MAX_SCALE * 100} onClick={() => camera.zoom(1.25)}>+</button>
            </div>
          </div>
          <div className="graph-canvas" tabIndex={0} role="region" aria-label="Workflow diagram. Drag to pan, scroll to zoom, arrow keys to move, 0 to fit." onKeyDown={onCanvasKey}>
            <svg ref={svgRef} aria-label="ASL state transitions" role="group">
              <defs><marker id="asl-arrow" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 8 4 0 8Z" fill="#aa9bd6" /></marker></defs>
              {graph.clusters.map(({ id, kind, label, x, y, width, height }) => (
                <g key={id} className="state-cluster" data-kind={kind} transform={`translate(${x - width / 2} ${y - height / 2})`}>
                  <rect width={width} height={height} rx="12" />
                  {kind === 'Branch' && <text className="cluster-label" x="12" y="4">{label}</text>}
                </g>
              ))}
              {graph.edges.map(edge => (
                <g key={edge.key} aria-label={`${edge.from}: ${edge.label} to ${edge.to}`}>
                  <title>{edge.from} → {edge.to} ({edge.label})</title>
                  <polyline points={edge.points.map(p => `${p.x},${p.y}`).join(' ')} fill="none" stroke="#aa9bd6" strokeWidth="1.5" markerEnd="url(#asl-arrow)" />
                  {edge.label !== 'Next' && <text className="edge-label" x={edge.x} y={edge.y + 4}>{edge.label}</text>}
                </g>
              ))}
              {graph.nodes.map(({ name, state, x, y, width, height }) => {
                const status = statusOf(name);
                const count = active.get(name)?.count ?? 0;
                const end = state.End === true || ['Succeed', 'Fail'].includes(state.Type);
                const shown = status && `${STATUS_LABEL[status] ?? status}${count > 1 ? ` ×${count}` : ''}`;
                const meta = [name === graph.start && 'Start', state.Type, end && 'End', shown].filter(Boolean).join(' · ');
                return (
                  <g key={name} transform={`translate(${x} ${y})`} className="state-node" data-status={status} data-state={name}
                    role="button" tabIndex={0} aria-pressed={inspected?.name === name} aria-label={`${name}: ${meta}`}
                    onClick={() => setSelected(name)}
                    onFocus={event => {
                      if (event.currentTarget.matches(':focus-visible')) camera.focusNode(name, { readable: false, onlyIfHidden: true });
                    }}
                    onKeyDown={event => {
                      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelected(name); }
                    }}>
                    <title>{name}: {meta}</title>
                    <rect x={-width / 2} y={-height / 2} width={width} height={height} rx={end ? 23 : 8} />
                    <text y="-4">{name.length > 29 ? `${name.slice(0, 28)}…` : name}</text>
                    <text className="state-meta" y="15">{meta}</text>
                  </g>
                );
              })}
              {graph.joins.map(({ id, owner, label, x, y, width, height }) => (
                <g key={id} transform={`translate(${x} ${y})`} className="join-node" data-status={statusOf(owner)}
                  aria-label={`${owner}: ${label}`} onClick={() => setSelected(owner)}>
                  <title>{owner}: {label}</title>
                  <rect x={-width / 2} y={-height / 2} width={width} height={height} rx={height / 2} />
                  <text y="4">{label}</text>
                </g>
              ))}
            </svg>
          </div>
          {inspected ? <div className="state-inspector"><strong>{inspected.name}</strong><pre>{JSON.stringify(inspected.state, null, 2)}</pre></div>
            : <p className="graph-hint">Drag to pan and scroll to zoom. Select a state to inspect its ASL, including its branch conditions. Parallel branches and Map iterations are drawn inside their state.</p>}
        </>
      )}
    </section>
  );
}
