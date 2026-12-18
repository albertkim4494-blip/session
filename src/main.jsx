import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { ErrorBoundary } from './components/ErrorBoundary.jsx'
import AuthGate from './components/AuthGate.jsx'

import { registerSW } from "virtual:pwa-register";

// A new deploy used to reload the page within a minute of landing, which wiped
// an in-progress workout (staged sets, a running circuit, a rest timer). Now the
// new version waits and is applied only when the app is in the background AND
// App reports nothing in progress (window.__sessionBusy, set in App.jsx). If
// that never happens it activates on the next cold start, as any service worker
// does once every tab/window of the app has closed.
let updateWaiting = false;
const applyUpdateIfIdle = () => {
  if (!updateWaiting) return;
  if (document.visibilityState !== "hidden") return;
  if (window.__sessionBusy) return;
  updateWaiting = false;
  updateSW(true);
};
const updateSW = registerSW({
  immediate: true,
  onNeedRefresh() {
    updateWaiting = true;
    applyUpdateIfIdle();
  },
  onRegisteredSW(swUrl, registration) {
    // Check for SW updates every 60 seconds so deployed fixes reach users quickly
    if (registration) {
      setInterval(() => { registration.update().catch(() => {}); }, 60 * 1000);
    }
  },
});
document.addEventListener("visibilitychange", applyUpdateIfIdle);

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <ErrorBoundary>
      <AuthGate />
    </ErrorBoundary>
  </StrictMode>,
)
