import { ApiError, type Doc2UApiClient } from '@doc2u/api-client';
import type { Note } from '@doc2u/contracts';

/** The online-only steps of a note. They never go through the outbox (Report 4.2). */
export interface NoteSigning {
  sign(noteId: string, version: number): Promise<Note>;
  /** Safe to repeat with the same `addendumId`. */
  addAddendum(noteId: string, addendumId: string, body: string): Promise<Note>;
}

export function createNoteSigning(api: Doc2UApiClient): NoteSigning {
  return {
    sign: (noteId, version) => explain(api.signNote(noteId, version)),
    addAddendum: (noteId, addendumId, body) =>
      explain(api.addNoteAddendum(noteId, addendumId, { body })),
  };
}

/** Turns API failures into messages the clinician can act on. */
async function explain(request: Promise<Note>): Promise<Note> {
  try {
    return await request;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.status === 0) {
      throw new Error('This needs a connection. Your text is saved on this device.', {
        cause: error,
      });
    }
    if (error.status === 412) {
      throw new Error('This note changed on another device. Check the latest version, then sign.', {
        cause: error,
      });
    }
    throw error;
  }
}
