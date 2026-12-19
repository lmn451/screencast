import { expect, type Page } from '@playwright/test';
import { DB_NAME, STORE_CHUNKS } from '../../../src/lib/db-shared.js';

// START acknowledges the recorder before the encoder produces its first frame.
export async function waitForRecordedData(page: Page, recordingId: string) {
  await expect
    .poll(
      () =>
        page.evaluate(
          ({ name, store, recordingId }) =>
            new Promise<number>((resolve, reject) => {
              const request = indexedDB.open(name);
              request.onerror = () => reject(request.error);
              request.onsuccess = () => {
                const db = request.result;
                const read = db.transaction(store).objectStore(store).get([recordingId, 0]);
                read.onerror = () => reject(read.error);
                read.onsuccess = () => resolve(read.result?.chunk.size ?? 0);
                db.close();
              };
            }),
          { name: DB_NAME, store: STORE_CHUNKS, recordingId }
        ),
      { timeout: 10000, message: 'Wait for the first nonempty recording chunk' }
    )
    .toBeGreaterThan(0);
}
