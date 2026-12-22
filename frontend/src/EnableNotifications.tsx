import { useEffect, useState } from 'react';
import { api } from './api';

const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

/** Shown while push is configured on the server and not yet allowed in this browser. */
export function EnableNotifications() {
  const [publicKey, setPublicKey] = useState<string>();
  const [enabled, setEnabled] = useState(() => supported && Notification.permission === 'granted');
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!supported) return;
    api.pushKey().then(
      (res) => setPublicKey(res.publicKey),
      () => setPublicKey(undefined), // not configured
    );
  }, []);

  // Already allowed: send the subscription again, in case the server never got it or dropped it.
  useEffect(() => {
    if (publicKey && Notification.permission === 'granted') subscribe(publicKey).catch(() => undefined);
  }, [publicKey]);

  if (!publicKey || enabled) return null;

  const enable = async () => {
    setError(undefined);
    try {
      // Must be the first thing after the click (iOS).
      if ((await Notification.requestPermission()) !== 'granted') {
        setError('Notifications are not allowed. Change this in the browser or system settings.');
        return;
      }
      await subscribe(publicKey);
      setEnabled(true);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <div className="enable-notifications">
      <button type="button" onClick={enable}>
        Enable notifications
      </button>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

async function subscribe(publicKey: string) {
  const registration = await navigator.serviceWorker.ready;
  const key = decodeKey(publicKey);
  // A subscription made with other VAPID keys (e.g. regenerated) makes subscribe() fail; replace it.
  const existing = await registration.pushManager.getSubscription();
  const existingKey = existing?.options.applicationServerKey;
  if (existing && (!existingKey || !sameBytes(new Uint8Array(existingKey), key))) await existing.unsubscribe();
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: key,
  });
  await api.pushSubscribe(subscription.toJSON());
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** VAPID keys are base64url; subscribe() wants the bytes. */
function decodeKey(key: string): Uint8Array<ArrayBuffer> {
  const binary = atob(key.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}
