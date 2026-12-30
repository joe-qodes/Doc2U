import { Doc2UApiClient } from '@doc2u/api-client';
import { API_BASE_URL, devAuthHeaders } from '../../dev-session';
import { PharmacistDesk } from './pharmacist-desk';
import { PrescriptionComposer } from './prescription-composer';

// The consultation screen still uses the dev clinician. The portal has a real sign-in.
export const prescriptionComposer = new PrescriptionComposer(
  new Doc2UApiClient({ baseUrl: API_BASE_URL, getAuthHeaders: devAuthHeaders }),
);

export const createPharmacistDesk = (token: string): PharmacistDesk =>
  new PharmacistDesk(
    new Doc2UApiClient({
      baseUrl: API_BASE_URL,
      getAuthHeaders: () => ({ Authorization: `Bearer ${token}` }),
    }),
  );
