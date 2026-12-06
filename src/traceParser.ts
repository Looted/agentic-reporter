import yauzl from 'yauzl';
import fs from 'fs';

/**
 * Extracts the last HTML snapshot from a Playwright trace.zip file.
 * Returns the path to the extracted file, or undefined if not found.
 *
 * Every archive, read stream and write stream gets an error handler, and the
 * promise is guarded against settling twice. `onEnd` awaits these operations,
 * so a single unsettled promise hangs the whole test run.
 */
export async function extractHtmlSnapshot(
  zipPath: string,
  outputPath: string
): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result?: string): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) {
        return finish(undefined);
      }

      let bestSnapshotEntry: yauzl.Entry | null = null;
      let lastTime = 0;

      zipfile.readEntry();
      zipfile.on('entry', (entry: yauzl.Entry) => {
        // Find .html files in the resources/ folder (this is where DOM snapshots are stored)
        if (entry.fileName.endsWith('.html') && entry.fileName.startsWith('resources/')) {
          // Update to the latest one based on LastModified
          if (entry.getLastModDate().getTime() > lastTime || !bestSnapshotEntry) {
            bestSnapshotEntry = entry;
            lastTime = entry.getLastModDate().getTime();
          }
        }
        zipfile.readEntry();
      });

      zipfile.on('end', () => {
        if (!bestSnapshotEntry) {
          return finish(undefined);
        }
        const target = bestSnapshotEntry;
        let extracting = false;

        // Reopen to extract the best one
        yauzl.open(zipPath, { lazyEntries: true }, (err2, zipfile2) => {
          if (err2 || !zipfile2) {
            return finish(undefined);
          }

          // `end` covers the case where the tracked entry was never matched,
          // and `error` covers an archive that fails to read. Without either,
          // neither this promise nor the run it blocks can ever complete.
          // Once extraction starts the stream outcomes are authoritative, so
          // `end` must not be allowed to preempt them.
          zipfile2.on('end', () => {
            if (!extracting) finish(undefined);
          });
          zipfile2.on('error', () => finish(undefined));

          zipfile2.readEntry();
          zipfile2.on('entry', (entry: yauzl.Entry) => {
            if (entry.fileName === target.fileName) {
              extracting = true;
              zipfile2.openReadStream(entry, (err3, readStream) => {
                if (err3 || !readStream) {
                  zipfile2.close();
                  return finish(undefined);
                }
                const writeStream = fs.createWriteStream(outputPath);
                // `.pipe()` does not forward source errors to the destination,
                // so the read stream needs its own handler.
                readStream.on('error', () => {
                  writeStream.destroy();
                  zipfile2.close();
                  finish(undefined);
                });
                readStream.pipe(writeStream);
                writeStream.on('finish', () => {
                  zipfile2.close();
                  finish(outputPath);
                });
                writeStream.on('error', () => {
                  zipfile2.close();
                  finish(undefined);
                });
              });
            } else {
              zipfile2.readEntry();
            }
          });
        });
      });

      zipfile.on('error', () => finish(undefined));
    });
  });
}
