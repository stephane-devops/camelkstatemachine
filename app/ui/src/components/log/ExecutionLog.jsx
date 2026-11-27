import { useLayoutEffect, useRef } from 'react';
import { decalage, decrireEvenement } from './events.js';
import './log.css';

const TERMINES = ['SUCCEEDED', 'FAILED', 'ABORTED'];

/** Journal réel d’une exécution : événements horodatés par Camel K, RabbitMQ, Knative et Redis. */
export function ExecutionLog({ events, status }) {
  const liste = useRef(null);
  const suivre = useRef(true);
  const origineSuivie = useRef(null);
  const enCours = events.length > 0 && !TERMINES.includes(status);
  const origine = events[0]?.timestamp ?? 0;

  useLayoutEffect(() => {
    // Une nouvelle exécution recolle le journal en bas ; sinon on respecte un défilement manuel.
    if (origineSuivie.current !== origine) suivre.current = true;
    origineSuivie.current = origine;
    const element = liste.current;
    if (element && suivre.current) element.scrollTop = element.scrollHeight;
  }, [events.length, origine]);

  return (
    <section className="event-log" aria-labelledby="event-log-titre">
      <div className="event-log-entete">
        <span id="event-log-titre"><i aria-hidden="true" className={enCours ? 'en-direct' : undefined} /> Event log</span>
        <span>{events.length ? `${events.length} events · ${enCours ? 'Live' : status}` : 'Waiting'}</span>
      </div>
      {events.length ? (
        <ol
          ref={liste}
          tabIndex={0}
          aria-label="Execution history events"
          onScroll={event => {
            const element = event.currentTarget;
            suivre.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
          }}
        >
          {events.map((event, index) => {
            const { detail, ton } = decrireEvenement(event);
            return (
              <li key={`${event.timestamp}-${index}`} className={ton ? `ton-${ton}` : undefined}>
                <time dateTime={new Date(event.timestamp).toISOString()} title={new Date(event.timestamp).toLocaleTimeString()}>
                  {decalage(event.timestamp, origine)}
                </time>
                <b className={`source-${event.source}`}>{event.source}</b>
                <span><em>{event.type}</em> {detail}</span>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="event-log-vide">Start an execution to follow its events: Camel K transitions, RabbitMQ submissions, Knative runs and Redis snapshots.</p>
      )}
    </section>
  );
}
