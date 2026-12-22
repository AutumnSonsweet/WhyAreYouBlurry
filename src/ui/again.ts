/** Pauses before trying again, in ms. */
const PAUSES = [500, 2000];

/** Runs `load`, and again after a pause when it fails; the last failure is passed on. */
export async function again<T>(load: () => Promise<T>): Promise<T> {
  for (const pause of PAUSES) {
    try {
      return await load();
    } catch {
      await new Promise((done) => setTimeout(done, pause));
    }
  }
  return load();
}
