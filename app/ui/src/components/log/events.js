const court = hash => (hash ? hash.slice(0, 8) : '—');

const erreur = event => `${event.error}${event.cause ? `: ${event.cause}` : ''}`;

/** Texte d’une ligne du journal pour un événement d’historique (noms AWS Step Functions). */
export function decrireEvenement(event) {
  const { detail, ton } = decrire(event);
  // Événements d’une branche Parallel ou d’une itération Map : « Fulfil[1] » indique où ils ont lieu.
  return { detail: event.path ? `${detail} · in ${event.path}` : detail, ton };
}

function decrire(event) {
  const { type, state } = event;
  switch (type) {
    case 'ExecutionStarted':
      return { detail: `StartAt ${state}` };
    case 'TaskStateEntered':
      return { detail: `${state} · ${event.resource}` };
    case 'TaskSubmitted':
      return { detail: event.queue };
    case 'TaskStarted':
      return { detail: [event.function ?? event.resource, event.functionRevision].filter(Boolean).join(' · ') };
    case 'TaskSucceeded':
      return { detail: [event.resource, event.durationMs != null && `${event.durationMs} ms`].filter(Boolean).join(' · ') };
    case 'TaskFailed':
      return { detail: `${event.resource} · ${erreur(event)}`, ton: 'alerte' };
    case 'ChoiceStateExited':
      return { detail: `${state} → ${event.next}` };
    case 'ParallelStateStarted':
      return { detail: `${state} · ${event.branches} branch${event.branches === 1 ? '' : 'es'}` };
    case 'MapStateStarted':
      return { detail: `${state} · ${event.length} item${event.length === 1 ? '' : 's'}` };
    case 'MapIterationStarted':
    case 'MapIterationSucceeded':
      return { detail: `${state}[${event.index}]`, ton: type === 'MapIterationSucceeded' ? 'succes' : undefined };
    case 'MapIterationAborted':
      return { detail: `${state}[${event.index}]`, ton: 'alerte' };
    case 'MapIterationFailed':
      return { detail: `${state}[${event.index}] · ${erreur(event)}`, ton: 'alerte' };
    case 'ParallelStateFailed':
    case 'MapStateFailed':
      return { detail: `${state} · ${erreur(event)}`, ton: 'alerte' };
    case 'ParallelStateSucceeded':
    case 'MapStateSucceeded':
      return { detail: state, ton: 'succes' };
    case 'ExecutionSucceeded':
      return { detail: `${state} · out=${court(event.outputHash)} · rev ${event.revision}`, ton: 'succes' };
    case 'ExecutionFailed':
      return { detail: `${state} · ${erreur(event)}`, ton: 'alerte' };
    default:
      if (type?.endsWith('StateExited')) return { detail: `${state} · in=${court(event.inputHash)} out=${court(event.outputHash)}` };
      if (type === 'FailStateEntered') return { detail: state, ton: 'alerte' };
      return { detail: state ?? '' };
  }
}

/** Décalage depuis le premier événement, au format du journal de la landing (`+00.0s`). */
export function decalage(timestamp, origine) {
  const secondes = Math.max(0, (timestamp - origine) / 1000);
  return `+${secondes.toFixed(1).padStart(4, '0')}s`;
}
