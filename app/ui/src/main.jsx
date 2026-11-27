import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.jsx';
import { DetachedGraph } from './components/graph/DetachedGraph.jsx';
import './style.css';
import './styles/landing.css';

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    {window.location.hash === '#/graph' ? <DetachedGraph /> : <App />}
  </React.StrictMode>,
);
