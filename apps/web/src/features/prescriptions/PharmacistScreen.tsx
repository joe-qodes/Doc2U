import type { Prescription } from '@doc2u/contracts';
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { PharmacistDesk } from './pharmacist-desk';

export function PharmacistScreen({ desk }: { desk: PharmacistDesk }) {
  const { prescriptions, busy, message } = useSyncExternalStore(desk.subscribe, desk.getState);

  useEffect(() => {
    void desk.load();
  }, [desk]);

  return (
    <>
      <h2>Prescriptions</h2>
      <button type="button" disabled={busy} onClick={() => void desk.load()}>
        Refresh
      </button>
      <p role="status">{message}</p>
      {prescriptions?.length === 0 && <p>Nothing to verify or dispense.</p>}
      <ul style={{ listStyle: 'none', padding: 0, display: 'grid', gap: 12 }}>
        {prescriptions?.map((prescription) => (
          <PrescriptionCard
            // A new status needs a new confirmation.
            key={`${prescription.id}-${prescription.version}`}
            prescription={prescription}
            busy={busy}
            desk={desk}
          />
        ))}
      </ul>
    </>
  );
}

function PrescriptionCard(props: {
  prescription: Prescription;
  busy: boolean;
  desk: PharmacistDesk;
}) {
  const { prescription, busy, desk } = props;
  const [confirming, setConfirming] = useState(false);
  const verified = prescription.status === 'VERIFIED';

  return (
    <li
      aria-label={`Prescription ${prescription.id.slice(0, 8)}`}
      style={{ border: '1px solid #cbd5e1', borderRadius: 8, padding: 12 }}
    >
      <strong>{prescription.id.slice(0, 8)}</strong>{' '}
      {verified ? 'Verified, ready to dispense' : 'Waiting to be verified'}
      <ul>
        {prescription.items.map((item, index) => (
          <li key={index}>
            {item.medicine}, {item.dose}, {item.frequency}, {item.duration_days}{' '}
            {item.duration_days === 1 ? 'day' : 'days'}
          </li>
        ))}
      </ul>
      {!verified && (
        <button type="button" disabled={busy} onClick={() => void desk.verify(prescription.id)}>
          Verify
        </button>
      )}
      {verified && !confirming && (
        <button type="button" disabled={busy} onClick={() => setConfirming(true)}>
          Dispense
        </button>
      )}
      {verified && confirming && (
        <div role="group" aria-label="Confirm dispensing">
          <p>This cannot be undone.</p>
          <button type="button" disabled={busy} onClick={() => void desk.dispense(prescription.id)}>
            Yes, dispensed
          </button>{' '}
          <button type="button" onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </div>
      )}
    </li>
  );
}
