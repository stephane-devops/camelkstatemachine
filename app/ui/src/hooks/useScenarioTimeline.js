import { useCallback, useEffect, useMemo, useState } from 'react';
import { SCENARIOS, construireTrames, etatScene } from '../components/landing/scenarios.js';

const TRAMES = SCENARIOS.map(construireTrames);

function suivante(p) {
  return p.trame + 1 < TRAMES[p.scenario].length
    ? { scenario: p.scenario, trame: p.trame + 1 }
    : { scenario: (p.scenario + 1) % SCENARIOS.length, trame: 0 };
}

/**
 * Fait avancer la démo de trame en trame (chaque trame dure `trame.duree` ms),
 * puis enchaîne le scénario suivant. `actif=false` fige la démo sur la trame courante.
 */
export function useScenarioTimeline(actif) {
  const [position, setPosition] = useState({ scenario: 0, trame: 0 });
  const scenario = SCENARIOS[position.scenario];
  const trames = TRAMES[position.scenario];

  useEffect(() => {
    if (!actif) return undefined;
    const { scenario: s, trame: t } = position;
    const timer = setTimeout(() => {
      // Un minuteur périmé (position déjà changée par un clic) ne fait rien.
      setPosition(p => (p.scenario === s && p.trame === t ? suivante(p) : p));
    }, trames[t].duree);
    return () => clearTimeout(timer);
  }, [actif, position, trames]);

  const choisir = useCallback(index => setPosition({ scenario: index, trame: 0 }), []);
  const vue = useMemo(() => etatScene(scenario, trames, position.trame), [scenario, trames, position.trame]);

  return {
    scenarios: SCENARIOS,
    scenario,
    index: position.scenario,
    progression: (position.trame + 1) / trames.length,
    vue,
    choisir,
  };
}
