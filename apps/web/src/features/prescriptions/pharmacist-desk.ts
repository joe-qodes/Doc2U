import { ApiError, type Doc2UApiClient } from '@doc2u/api-client';
import type { Prescription } from '@doc2u/contracts';
import { StateHolder } from './state-holder';

export interface DeskState {
  /** Null until the first load finishes. */
  prescriptions: Prescription[] | null;
  busy: boolean;
  message: string | null;
}

type DeskApi = Pick<
  Doc2UApiClient,
  'listPendingPrescriptions' | 'verifyPrescription' | 'dispensePrescription'
>;

/** The pharmacist's work list. Every step is online only and confirmed by the server. */
export class PharmacistDesk extends StateHolder<DeskState> {
  constructor(private readonly api: DeskApi) {
    super({ prescriptions: null, busy: false, message: null });
  }

  load(): Promise<void> {
    return this.run(null, async () => undefined);
  }

  verify(id: string): Promise<void> {
    return this.run('Verified.', () => this.api.verifyPrescription(id));
  }

  dispense(id: string): Promise<void> {
    return this.run('Dispensed.', () => this.api.dispensePrescription(id));
  }

  /** Always reloads, because another pharmacist may have acted or a reply may have been lost. */
  private async run(done: string | null, action: () => Promise<unknown>): Promise<void> {
    if (this.getState().busy) return;
    this.update({ busy: true, message: null });
    let message = done;
    try {
      await action();
    } catch (error) {
      message = describe(error);
    }
    try {
      this.update({ prescriptions: await this.api.listPendingPrescriptions() });
    } catch (error) {
      message = [message, `The list may be out of date. ${describe(error)}`]
        .filter(Boolean)
        .join(' ');
    }
    this.update({ busy: false, message });
  }
}

function describe(error: unknown): string {
  if (error instanceof ApiError && error.status === 0) return 'No connection to the server.';
  return error instanceof Error ? error.message : 'Something went wrong.';
}
