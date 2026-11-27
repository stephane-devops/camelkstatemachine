export function Journal({ lignes }) {
  return (
    <aside className="journal" aria-label="Demo event log">
      <div className="journal-entete">
        <span><i aria-hidden="true" /> Event log</span>
        <span>Simulated</span>
      </div>
      <ol>
        {lignes.map(ligne => (
          <li key={ligne.id} className={ligne.ton ? `ton-${ligne.ton}` : undefined}>
            <time>{ligne.t}</time>
            <b className={`tag-${ligne.tag}`}>{ligne.tag}</b>
            <span>{ligne.texte}</span>
          </li>
        ))}
      </ol>
    </aside>
  );
}
