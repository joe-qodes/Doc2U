import { ApiError, type Doc2UApiClient } from '@doc2u/api-client';
import type { SyncTransport } from '@doc2u/sync-core';

/** Adapter from the REST client to the port the sync engine expects. */
export function createSyncTransport(api: Doc2UApiClient): SyncTransport {
  return {
    submit: (batch) => api.submitSyncOperations(batch),
    pull: (cursor) => api.getSyncChanges(cursor),
    isResyncRequired: (error) => error instanceof ApiError && error.status === 410,
  };
}
