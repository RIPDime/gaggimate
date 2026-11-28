import { useContext, useEffect, useState } from 'preact/hooks';
import { ApiServiceContext, connectionHealth } from '../services/ApiService.js';

// Small floating badge for the machine link. Hidden while data is flowing; shows
// "waiting for data" when the machine goes quiet, and a countdown plus a
// Reconnect button while disconnected. Plain strings on purpose (not lingui) so
// they render as-is until the catalogs are re-extracted.
export function ConnectionStatus() {
  const apiService = useContext(ApiServiceContext);
  const health = connectionHealth.value;
  const [now, setNow] = useState(Date.now());

  const waiting = health.state === 'waiting' || health.state === 'connecting';
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [waiting]);

  if (health.state === 'closed') return null;
  if (health.state === 'open' && !health.staleMs) return null;

  let text;
  let tone = 'alert-warning';
  if (health.state === 'open') {
    text = `No data from machine for ${Math.round(health.staleMs / 1000)}s`;
    tone = 'alert-info';
  } else if (health.state === 'connecting') {
    text = 'Connecting to machine…';
  } else {
    const secs = Math.max(0, Math.ceil((health.nextRetryAt - now) / 1000));
    const down = health.disconnectedSince ? Math.round((now - health.disconnectedSince) / 1000) : 0;
    text = `Machine offline${down >= 5 ? ` (${down}s)` : ''} · retry ${secs > 0 ? `in ${secs}s` : 'now'}`;
  }

  return (
    <div className='pointer-events-none fixed top-[max(0.5rem,env(safe-area-inset-top))] right-[max(0.5rem,env(safe-area-inset-right))] z-50'>
      <div
        role='status'
        className={`alert ${tone} pointer-events-auto flex items-center gap-3 px-3 py-2 text-sm shadow-lg`}
      >
        {health.state !== 'open' && <span className='loading loading-spinner loading-xs' />}
        <span>{text}</span>
        {health.state !== 'connecting' && (
          <button
            type='button'
            className='btn btn-xs btn-outline'
            onClick={() => apiService?.reconnectNow()}
          >
            Reconnect
          </button>
        )}
      </div>
    </div>
  );
}
