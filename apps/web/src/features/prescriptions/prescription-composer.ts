import { ApiError, type Doc2UApiClient } from '@doc2u/api-client';
import { IssuePrescriptionRequestSchema, type IssuePrescriptionRequest } from '@doc2u/contracts';
import { StateHolder } from './state-holder';

export interface MedicineRow {
  medicine: string;
  dose: string;
  frequency: string;
  days: string;
}

export interface ComposerState {
  rows: MedicineRow[];
  /** UNCERTAIN: the request got no clear answer, so it may or may not have been issued. */
  phase: 'EDITING' | 'SENDING' | 'UNCERTAIN';
  message: string | null;
}

const EMPTY_ROW: MedicineRow = { medicine: '', dose: '', frequency: '', days: '' };

/** Issuing is online only. A prescription is never queued for later. */
export class PrescriptionComposer extends StateHolder<ComposerState> {
  /** Kept until the server answers, so a retry repeats this request instead of issuing another. */
  private request: { id: string; input: IssuePrescriptionRequest } | null = null;

  constructor(private readonly api: Pick<Doc2UApiClient, 'issuePrescription'>) {
    super({ rows: [EMPTY_ROW], phase: 'EDITING', message: null });
  }

  edit(index: number, patch: Partial<MedicineRow>): void {
    if (this.getState().phase !== 'EDITING') return;
    const rows = this.getState().rows.map((row, i) => (i === index ? { ...row, ...patch } : row));
    this.update({ rows, message: null });
  }

  addRow(): void {
    if (this.getState().phase !== 'EDITING') return;
    this.update({ rows: [...this.getState().rows, EMPTY_ROW] });
  }

  removeRow(index: number): void {
    const { rows, phase } = this.getState();
    if (phase !== 'EDITING' || rows.length === 1) return;
    this.update({ rows: rows.filter((_, i) => i !== index) });
  }

  async issue(consultationId: string): Promise<void> {
    if (this.getState().phase !== 'EDITING') return;
    const input = IssuePrescriptionRequestSchema.safeParse({
      consultation_id: consultationId,
      items: this.getState().rows.map(({ days, ...row }) => ({
        ...row,
        duration_days: Number(days),
      })),
    });
    if (!input.success) {
      this.update({ message: 'Fill in every field. Days must be a whole number from 1 to 365.' });
      return;
    }
    this.request = { id: crypto.randomUUID(), input: input.data };
    await this.send();
  }

  async retry(): Promise<void> {
    if (this.getState().phase === 'UNCERTAIN') await this.send();
  }

  private async send(): Promise<void> {
    if (!this.request) return;
    this.update({ phase: 'SENDING', message: null });
    try {
      const { id } = await this.api.issuePrescription(this.request.id, this.request.input);
      this.request = null;
      this.update({
        rows: [EMPTY_ROW],
        phase: 'EDITING',
        message: `Prescription ${id.slice(0, 8)} issued. The pharmacist can see it now.`,
      });
    } catch (error) {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
        this.request = null;
        this.update({ phase: 'EDITING', message: `Not issued. ${error.message}` });
        return;
      }
      this.update({
        phase: 'UNCERTAIN',
        message:
          'No answer from the server, so this may not have been issued. Try again when online.',
      });
    }
  }
}
