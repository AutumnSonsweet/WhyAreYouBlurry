// What survives a reload: the picture's file, the limit, the size, the edit log and the tool
// settings, in IndexedDB. The same file, limit and edits give the same bytes again.
//
// The file is kept as bytes, not as a Blob (WebKit refuses Blobs in IndexedDB in private
// windows), under a key of its own, written once per picture; edits rewrite only the small rest.
// There is one place for all tabs: the tab that saves last has it.

import type { EditLogJson } from '../app/edit-log.ts';

export interface Saved {
  file: Blob;
  name: string;
  budget: number;
  /** 'auto', or "WxH". */
  size: string;
  log: EditLogJson;
  settings: Record<string, unknown>;
}

const DB = 'why-are-you-blurry';
const STORE = 'state';
const KEY = 'current';
const FILE_KEY = 'file';

/**
 * In localStorage from when a picture is closed until it is gone from IndexedDB, which may take
 * longer than a page being left waits for. A page that finds it removes the picture first.
 */
const CLOSED_KEY = 'wayb-closed';

function markClosed(on: boolean): void {
  try {
    if (on) localStorage.setItem(CLOSED_KEY, '1');
    else localStorage.removeItem(CLOSED_KEY);
  } catch {
    // Storage is turned off: IndexedDB is too.
  }
}

function isMarkedClosed(): boolean {
  try {
    return localStorage.getItem(CLOSED_KEY) !== null;
  } catch {
    return false;
  }
}

/** `fileId`: the StoredFile it goes with. */
type State = Omit<Saved, 'file'> & { fileId: number };
interface StoredFile {
  id: number;
  bytes: ArrayBuffer;
  type: string;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Runs `body` in one transaction; once it is committed, resolves with what `body` returns. */
async function run<T>(
  mode: IDBTransactionMode,
  body: (store: IDBObjectStore) => () => T,
): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const result = body(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(result());
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** The picture of this tab last saved or loaded, and its id. Another tab may have put its own in
 *  the place since. */
let mine: { file: Blob; id: number } | null = null;

export async function loadSaved(): Promise<Saved | null> {
  if (isMarkedClosed()) {
    await clearSaved();
    return null;
  }
  try {
    const [state, file] = await run('readonly', (s) => {
      const state = s.get(KEY);
      const file = s.get(FILE_KEY);
      return () => [state.result as State | undefined, file.result as StoredFile | undefined];
    });
    if (!state || !file || state.fileId !== file.id || !(file.bytes instanceof ArrayBuffer))
      return null;
    const blob = new Blob([file.bytes], { type: file.type });
    mine = { file: blob, id: file.id };
    const { fileId: _, ...rest } = state;
    return { ...rest, file: blob };
  } catch {
    return null;
  }
}

let pending: Saved | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let writing: Promise<void> = Promise.resolve();
/** Pictures closed whose removal is still to come. */
let closing = 0;

/** Saves a little later, so that a burst of edits is written once. Failures are ignored: the page
 *  works without storage (full disks, storage turned off). */
export function save(state: Saved): void {
  pending = state;
  if (timer) return;
  timer = setTimeout(flush, 400);
}

/** Writes what is pending now; writes happen one after another. */
export function flush(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  const state = pending;
  pending = null;
  if (!state) return writing;
  writing = writing.then(() => write(state));
  return writing;
}

async function write({ file, ...rest }: Saved): Promise<void> {
  try {
    if (mine?.file !== file) mine = { file, id: newId() };
    const { id } = mine;
    const state: State = { ...rest, fileId: id };
    if (!(await writeState(state, null)))
      await writeState(state, { id, bytes: await file.arrayBuffer(), type: file.type });
    // (Closed in another tab that had no time to remove it, this picture is here to stay.)
    if (!closing) markClosed(false);
  } catch {
    // Nothing to do: the next save tries again.
  }
}

/** Not the same in two tabs. */
const newId = (): number => Date.now() + Math.random();

/** Writes `state`, with its file or beside it; false, with nothing written, if the file there is
 *  another one. */
function writeState(state: State, file: StoredFile | null): Promise<boolean> {
  return run('readwrite', (s) => {
    let fits = file !== null;
    if (file) {
      s.put(file, FILE_KEY);
      s.put(state, KEY);
    } else {
      const before = s.get(KEY);
      before.onsuccess = () => {
        fits = (before.result as State | undefined)?.fileId === state.fileId;
        if (fits) s.put(state, KEY);
      };
    }
    return () => fits;
  });
}

/** Removes what is saved, and what was about to be. */
export function clearSaved(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  pending = null;
  mine = null;
  closing++;
  markClosed(true);
  writing = writing.then(async () => {
    try {
      await run('readwrite', (s) => {
        s.clear();
        return () => undefined;
      });
      if (closing === 1) markClosed(false);
    } catch {
      // No storage, nothing in it.
    } finally {
      closing--;
    }
  });
  return writing;
}
