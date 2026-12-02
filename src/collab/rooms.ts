/** Longest room name accepted. Room names become storage keys and file names. */
export const MAX_ROOM_NAME_LENGTH = 128;

/**
 * Letters, digits, `_`, `-`, `.` and `:` (for namespacing like `team:doc-1`),
 * starting with a letter or digit. No slashes, spaces or `..`, so a name is
 * safe as a file name and a database key as-is.
 */
const ROOM_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;

export function isValidRoomName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= MAX_ROOM_NAME_LENGTH &&
    ROOM_NAME_RE.test(name) &&
    !name.includes("..")
  );
}

/** Throws unless `name` is a valid room name. Storage calls this before touching disk. */
export function assertValidRoomName(name: string): void {
  if (!isValidRoomName(name)) throw new Error(`Invalid room name: ${JSON.stringify(String(name).slice(0, 50))}`);
}
