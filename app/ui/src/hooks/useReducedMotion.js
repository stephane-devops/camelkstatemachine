import { useEffect, useState } from 'react';

const requete = '(prefers-reduced-motion: reduce)';

export function useReducedMotion() {
  const [reduit, setReduit] = useState(() => window.matchMedia(requete).matches);
  useEffect(() => {
    const media = window.matchMedia(requete);
    const ecouter = () => setReduit(media.matches);
    media.addEventListener('change', ecouter);
    return () => media.removeEventListener('change', ecouter);
  }, []);
  return reduit;
}
