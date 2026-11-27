import { FINS, SEGMENTS, STATIONS, positionDe } from './scenarios.js';

const RAYON = 28;
const cote = RAYON * Math.sqrt(3) / 2;
const HEXAGONE = `M0 ${-RAYON} L${cote} ${-RAYON / 2} L${cote} ${RAYON / 2} L0 ${RAYON} L${-cote} ${RAYON / 2} L${-cote} ${-RAYON / 2} Z`;
const GLYPHES = {
  repos: 'M-3.5 0 a3.5 3.5 0 1 0 7 0 a3.5 3.5 0 1 0 -7 0',
  actif: 'M-3.5 0 a3.5 3.5 0 1 0 7 0 a3.5 3.5 0 1 0 -7 0',
  fait: 'M-8 0.5 L-2.5 6 L8.5 -6',
  refuse: 'M-6.5 -6.5 L6.5 6.5 M6.5 -6.5 L-6.5 6.5',
  compense: 'M8 0 H-8 M-3 -5.5 L-8.5 0 L-3 5.5',
};
const ALVEOLE = 'M21 0 L42 12 L42 36 L21 48 L0 36 L0 12 Z M21 48 V72';

const idSegment = segment => `${segment.de}>${segment.vers}`;

function Pod({ station, statut }) {
  const enHaut = station.y < 170;
  return (
    <g className={`pod pod-${statut}${station.compensation ? ' pod-comp' : ''}`} transform={`translate(${station.x} ${station.y})`}>
      <circle className="pod-onde" r={RAYON + 4} />
      <path className="pod-hex" d={HEXAGONE} />
      <path className="pod-glyphe" d={GLYPHES[statut]} />
      <text className="pod-nom" y={enHaut ? -56 : 54} textAnchor="middle">{station.label}</text>
      <text className="pod-fn" y={enHaut ? -42 : 68} textAnchor="middle">kn/{station.fn}</text>
    </g>
  );
}

export function RouteScene({ vue, scenario }) {
  const { statuts, parcourus, payload, termine, refus, revision, courante } = vue;
  const etiquetteEnBas = payload.y < 170;

  return (
    <svg className="route-scene" viewBox="0 0 1280 420" role="img" aria-label={`Animated demonstration: ${scenario.titre}`}>
      <defs>
        <pattern id="lp-alveoles" width="42" height="72" patternUnits="userSpaceOnUse">
          <path d={ALVEOLE} fill="none" />
        </pattern>
      </defs>
      <rect className="alveoles" width="1280" height="420" fill="url(#lp-alveoles)" />
      <text className="voie-titre" x="28" y="36">SUCCESS PATH</text>
      <text className="voie-titre voie-comp" x="28" y="344">COMPENSATION</text>

      <g className="rails">
        {SEGMENTS.map(segment => {
          const a = positionDe(segment.de);
          const b = positionDe(segment.vers);
          const d = `M${a.x} ${a.y} L${b.x} ${b.y}`;
          const comp = segment.compensation ? ' comp' : '';
          return (
            <g key={idSegment(segment)}>
              <path className={`rail${comp}`} d={d} />
              <path className={`flux${comp}`} d={d} />
              <path className={`trace${comp}${parcourus.has(idSegment(segment)) ? ' on' : ''}`} d={d} pathLength="1" />
            </g>
          );
        })}
      </g>

      <g className="portes">
        {SEGMENTS.filter(segment => segment.choix).map(segment => {
          const a = positionDe(segment.de);
          const b = positionDe(segment.vers);
          return (
            <g key={segment.choix} className={`porte${parcourus.has(idSegment(segment)) ? ' on' : ''}`} transform={`translate(${(a.x + b.x) / 2} ${(a.y + b.y) / 2})`}>
              <title>{`Choice ${segment.choix}`}</title>
              <rect x="-6" y="-6" width="12" height="12" rx="2.5" transform="rotate(45)" />
            </g>
          );
        })}
      </g>

      {Object.entries(STATIONS).map(([cle, station]) => (
        <Pod key={cle} station={station} statut={statuts[cle] ?? 'repos'} />
      ))}

      {Object.entries(FINS).map(([cle, fin]) => (
        <g key={cle} className={`fin fin-${cle.toLowerCase()}${termine === cle ? ' on' : ''}`} transform={`translate(${fin.x + fin.badge} ${fin.y})`}>
          <rect x="-56" y="-17" width="112" height="34" rx="17" />
          <text y="4.5" textAnchor="middle">{fin.statut}</text>
        </g>
      ))}

      <g
        className={`payload${payload.visible ? '' : ' cache'}${refus ? ' comp' : ''}${courante.type === 'depart' ? ' sans-transition' : ''}`}
        style={{ transform: `translate(${payload.x}px, ${payload.y}px)` }}
      >
        <circle className="payload-halo" r="22" />
        <circle className="payload-orbe" r="8.5" />
        <g className="payload-etiquette" style={{ transform: `translateY(${etiquetteEnBas ? 44 : -44}px)` }}>
          <rect x="-64" y="-13" width="128" height="26" rx="13" />
          <text y="4" textAnchor="middle">{scenario.commande} · rev {revision}</text>
        </g>
      </g>
    </svg>
  );
}
