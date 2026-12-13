// Dieses Modul läuft auch dann, wenn der Server ein leeres App-Modul liefert.
const status = document.querySelector('#startup-status span');
if (status) status.textContent = 'Die Seite konnte nicht vollständig geladen werden.';

if ('serviceWorker' in navigator && window.isSecureContext) {
  const worker = new URL('./service-worker.js', import.meta.url);
  if (status) {
    // Erst der neue Worker kann die vollständigen Dateien aus seinem Cache liefern.
    // Eine bereits gestartete Kamera darf durch ein Update nie unterbrochen werden.
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (navigator.serviceWorker.controller?.scriptURL === worker.href && !document.body.dataset.ready) {
        window.location.reload();
      }
    }, { once: true });
  }
  navigator.serviceWorker.register(worker, { updateViaCache: 'none' }).catch(() => {
    const hint = document.querySelector('#environment-status');
    if (!status && hint && !hint.textContent) {
      hint.textContent = 'Die App ist nutzbar, konnte aber den Offline-Modus nicht aktivieren.';
    }
  });
}
