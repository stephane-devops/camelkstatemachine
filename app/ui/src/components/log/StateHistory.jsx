const court = hash => (hash ? hash.slice(0, 12) : '—');

const texte = valeur => {
  const json = JSON.stringify(valeur, null, 2);
  return json.length > 6000 ? `${json.slice(0, 6000)}\n… (${json.length - 6000} more characters)` : json;
};

function Bloc({ titre, valeur, ton }) {
  if (valeur === undefined) return null;
  return (
    <section className={`step-data${ton ? ` ${ton}` : ''}`}>
      <h4>{titre}</h4>
      <pre>{texte(valeur)}</pre>
    </section>
  );
}

// The n-th visit of a state (loops revisit it) matches the n-th group of task events for the same state and path.
function evenementsDe(events, step, rang) {
  const cle = event => `${event.state}|${event.path ?? ''}`;
  const lot = events.filter(event => cle(event) === `${step.state}|${step.path ?? ''}`
    && ['TaskStarted', 'TaskSucceeded', 'TaskFailed', 'TaskSubmitted'].includes(event.type));
  const departs = lot.filter(event => event.type === 'TaskSubmitted');
  if (!departs.length) return lot;
  const debut = lot.indexOf(departs[rang]);
  if (debut < 0) return [];
  const fin = departs[rang + 1] ? lot.indexOf(departs[rang + 1]) : lot.length;
  return lot.slice(debut, fin);
}

function Tache({ evenements }) {
  const [soumis, demarre, fin] = ['TaskSubmitted', 'TaskStarted', 'TaskSucceeded'].map(type => evenements.find(e => e.type === type));
  const echec = evenements.find(e => e.type === 'TaskFailed');
  const terminal = fin ?? echec;
  if (!soumis && !demarre && !terminal) return null;
  const lignes = [
    ['Resource', (demarre ?? terminal ?? soumis)?.resource],
    ['Function', demarre?.function ?? terminal?.function],
    ['Revision', demarre?.functionRevision ?? terminal?.functionRevision],
    ['Queue', soumis?.queue],
    ['Duration', terminal?.durationMs != null ? `${terminal.durationMs} ms` : undefined],
  ].filter(([, valeur]) => valeur);
  return (
    <section className="step-data">
      <h4>Task</h4>
      <dl>{lignes.map(([nom, valeur]) => <div key={nom}><dt>{nom}</dt><dd>{valeur}</dd></div>)}</dl>
    </section>
  );
}

/** State history: each visited state expands to its input, task call, result and output. */
export function StateHistory({ history, events }) {
  const vues = new Map();
  return (
    <div className="history">
      {history.map((step, index) => {
        const cle = `${step.state}|${step.path ?? ''}`;
        const rang = vues.get(cle) ?? 0;
        vues.set(cle, rang + 1);
        const echec = step.status === 'FAILED';
        const resultatDifferent = step.result !== undefined && JSON.stringify(step.result) !== JSON.stringify(step.output);
        return (
          <details key={`${step.visitId ?? step.state}-${index}`} className={`history-step${echec ? ' failed' : ''}`}>
            <summary>
              <strong>{step.state}{step.path && <em className="history-path"> in {step.path}</em>}</strong>
              <span>{step.status}</span>
              <small>input {court(step.inputHash)} · output {court(step.outputHash)}</small>
            </summary>
            <div className="step-body">
              <Tache evenements={evenementsDe(events, step, rang)} />
              <Bloc titre="Input" valeur={step.input} />
              {echec
                ? <Bloc titre="Error" valeur={step.result} ton="error" />
                : resultatDifferent && <Bloc titre="Result" valeur={step.result} />}
              {!echec && <Bloc titre="Output" valeur={step.output} />}
              {step.input === undefined && step.output === undefined && <p>No payload recorded for this state.</p>}
            </div>
          </details>
        );
      })}
      {!history.length && <p>No completed states yet.</p>}
    </div>
  );
}
