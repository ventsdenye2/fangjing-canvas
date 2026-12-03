import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';

if (window.parent !== window && new URLSearchParams(location.search).get('embedded') === 'canvas') {
    document.documentElement.dataset.canvasTheme = window.frameElement?.getAttribute('data-canvas-theme') === 'light' ? 'light' : 'dark';
}
createRoot(document.getElementById('root')!).render(<App />);
