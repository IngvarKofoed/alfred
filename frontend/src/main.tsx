import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Service worker: makes the app installable (PWA) and shows Web Push notifications.
// Browsers only allow it on HTTPS or localhost.
if ('serviceWorker' in navigator && window.isSecureContext) {
  // A clicked notification asks the open window to show its agent.
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'navigate') location.hash = new URL(e.data.url, location.origin).hash;
  });
  navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('Service worker registration failed', err));
}
