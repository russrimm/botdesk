import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import { captureInstallPrompt } from './pwa/install';
import './styles/tokens.css';
import './styles/base.css';
import './styles/ui.css';
import './styles/shell.css';
import './styles/chat.css';
import './styles/computer.css';
import './styles/pages.css';

captureInstallPrompt();

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

if (import.meta.env.PROD) {
  void import('./pwa/register').then(({ registerServiceWorker }) =>
    registerServiceWorker((apply) => {
      // A new version is ready: offer a reload instead of swapping the app under the user.
      const bar = document.createElement('div');
      bar.className = 'update-bar';
      bar.setAttribute('role', 'status');
      const text = document.createElement('span');
      text.textContent = 'A new version of BotDesk is ready.';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn--sm btn--primary';
      button.textContent = 'Reload';
      button.addEventListener('click', apply);
      bar.append(text, button);
      document.body.append(bar);
    }),
  );
}
