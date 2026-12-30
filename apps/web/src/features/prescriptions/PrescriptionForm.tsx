import { useSyncExternalStore, type FormEvent } from 'react';
import type { MedicineRow, PrescriptionComposer } from './prescription-composer';

const FIELDS: { key: keyof MedicineRow; label: string; type?: 'number' }[] = [
  { key: 'medicine', label: 'Medicine' },
  { key: 'dose', label: 'Dose' },
  { key: 'frequency', label: 'How often' },
  { key: 'days', label: 'Days', type: 'number' },
];

export function PrescriptionForm(props: {
  composer: PrescriptionComposer;
  consultationId: string;
}) {
  const { composer } = props;
  const { rows, phase, message } = useSyncExternalStore(composer.subscribe, composer.getState);
  const consultationId = props.consultationId.trim();

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    void composer.issue(consultationId);
  }

  return (
    <section
      aria-labelledby="prescription-heading"
      style={{ border: '1px solid #cbd5e1', borderRadius: 8, padding: '1rem', marginTop: '1rem' }}
    >
      <h2 id="prescription-heading" style={{ margin: '0 0 8px', fontSize: 16 }}>
        Prescription
      </h2>
      <form onSubmit={onSubmit}>
        <fieldset disabled={phase !== 'EDITING'} style={{ border: 0, margin: 0, padding: 0 }}>
          {rows.map((row, index) => (
            <div
              key={index}
              role="group"
              aria-label={`Medicine ${index + 1}`}
              style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}
            >
              {FIELDS.map(({ key, label, type }) => (
                <label key={key} style={{ fontSize: 13, flex: '1 1 120px' }}>
                  {label}
                  <input
                    required
                    type={type ?? 'text'}
                    {...(type && { min: 1, max: 365 })}
                    value={row[key]}
                    onChange={(e) => composer.edit(index, { [key]: e.target.value })}
                    style={{ width: '100%', padding: 8, marginTop: 4, boxSizing: 'border-box' }}
                  />
                </label>
              ))}
              {rows.length > 1 && (
                <button type="button" onClick={() => composer.removeRow(index)}>
                  Remove
                </button>
              )}
            </div>
          ))}
          <button type="button" onClick={() => composer.addRow()}>
            Add medicine
          </button>{' '}
          <button type="submit" disabled={!consultationId}>
            {phase === 'SENDING' ? 'Issuing…' : 'Issue prescription'}
          </button>
        </fieldset>
      </form>
      {!consultationId && <p>Open a consultation first.</p>}
      <p role="status">{message}</p>
      {phase === 'UNCERTAIN' && (
        <button type="button" onClick={() => void composer.retry()}>
          Try again
        </button>
      )}
    </section>
  );
}
