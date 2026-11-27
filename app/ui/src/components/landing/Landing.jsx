import { useEffect, useRef, useState } from 'react';
import icone from '../../assets/icone.svg';
import { useReducedMotion } from '../../hooks/useReducedMotion.js';
import { useScenarioTimeline } from '../../hooks/useScenarioTimeline.js';
import { Journal } from './Journal.jsx';
import { RouteScene } from './RouteScene.jsx';

const PILIERS = [
  { nom: 'Camel K', role: 'Routes each ASL step' },
  { nom: 'RabbitMQ', role: 'Delivers task messages' },
  { nom: 'Knative', role: 'Runs the business logic' },
  { nom: 'Redis', role: 'Stores snapshots and hashes' },
];

/** Landing plein écran (dialogue modal). Échap ou « Ouvrir l’atelier » la ferme. */
export function Landing({ ouvert, onFermer }) {
  const dialogue = useRef(null);
  const reduit = useReducedMotion();
  const [pause, setPause] = useState(reduit);
  const demo = useScenarioTimeline(ouvert && !pause);

  useEffect(() => {
    const d = dialogue.current;
    if (ouvert && !d.open) d.showModal();
    else if (!ouvert && d.open) d.close();
  }, [ouvert]);

  return (
    <dialog id="landing" ref={dialogue} aria-labelledby="landing-titre" className={pause ? 'en-pause' : undefined} onClose={onFermer}>
      <div className="aurore" aria-hidden="true"><i /><i /><i /></div>
      <svg className="ruche" viewBox="-100 -100 200 200" aria-hidden="true">
        <path d="M0 -92 L79.7 -46 L79.7 46 L0 92 L-79.7 46 L-79.7 -46 Z" />
        <path d="M0 -70 L60.6 -35 L60.6 35 L0 70 L-60.6 35 L-60.6 -35 Z" />
      </svg>

      <div className="landing-page">
        <header className="landing-barre">
          <span className="marque"><img src={icone} alt="" width="42" height="42" /> Camel K <b>State Machine</b></span>
          <span className="pastille"><i aria-hidden="true" /> kind-camelkstatemachine</span>
        </header>

        <section className="landing-hero">
          <p className="surtitre">ASL · CAMEL K · RABBITMQ · KNATIVE · REDIS</p>
          <h1 id="landing-titre">The payload <span>carries the state.</span></h1>
          <p className="chapo">
            Follow an order from stock reservation to delivery. Camel K routes each step;
            if shipping fails, the workflow reverses the payment and releases the stock.
          </p>
          <div className="landing-actions">
            <button type="button" id="ouvrir-atelier" onClick={() => dialogue.current.close()}>
              Open studio <span aria-hidden="true">→</span>
            </button>
            <button type="button" id="basculer-demo" aria-pressed={pause} onClick={() => setPause(p => !p)}>
              {pause ? 'Resume demo' : 'Pause demo'}
            </button>
          </div>
        </section>

        <section className="landing-demo" aria-label="Order workflow demonstration">
          <div className="demo-onglets">
            {demo.scenarios.map((scenario, index) => (
              <button
                type="button"
                key={scenario.id}
                aria-pressed={index === demo.index}
                className={scenario.fin === 'ECHEC' ? 'onglet-echec' : undefined}
                onClick={() => demo.choisir(index)}
              >
                <small>{scenario.commande}</small>
                {scenario.titre}
                {index === demo.index && <i style={{ transform: `scaleX(${demo.progression})` }} aria-hidden="true" />}
              </button>
            ))}
            <span className="demo-note">Animated demo · no cluster data</span>
          </div>
          <div className="demo-corps">
            <RouteScene vue={demo.vue} scenario={demo.scenario} />
            <Journal lignes={demo.vue.lignes} />
          </div>
        </section>

        <ul className="piliers">
          {PILIERS.map((pilier, index) => (
            <li key={pilier.nom}><span>{String(index + 1).padStart(2, '0')}</span><strong>{pilier.nom}</strong><small>{pilier.role}</small></li>
          ))}
        </ul>
      </div>
    </dialog>
  );
}
