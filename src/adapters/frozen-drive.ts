import type { DrivePort, DriveWriteResult } from "../ports.js";
import {
  MindError,
  type DriveFileContent,
  type DriveFileMeta,
} from "../types.js";

/**
 * Frozen DrivePort adapter for remote/server deployments:
 * hides legacy Drive files without deleting any on-disk files or DB rows,
 * and rejects Drive writes with `ACCESS_DENIED` (wire `forbidden`).
 */
export class FrozenDriveAdapter implements DrivePort {
  readonly kind = "local" as const;
  readonly frozen = true as const;

  async init(): Promise<void> {}

  async readFile(): Promise<DriveFileContent | null> {
    return null;
  }

  async listFiles(): Promise<DriveFileMeta[]> {
    return [];
  }

  async writeFile(): Promise<DriveWriteResult> {
    throw new MindError(
      "ACCESS_DENIED",
      "Legacy MindRealm Drive is frozen; attach immutable files to entries instead.",
    );
  }

  async restoreFromSnapshots(): Promise<number> {
    return 0;
  }

  async close(): Promise<void> {}
}
