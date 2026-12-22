// Why a 3MF project cannot be sliced (docs/SLICING_3MF.md of the main repository): the code of the failed slicing and
// a short English detail. The detail never quotes the file: it is a stranger's.

import type { SlicingErrorCode } from '../../../shared/slicing.ts';

export type ProjectErrorCode = Extract<
  SlicingErrorCode,
  | 'project_invalid'
  | 'project_unsupported'
  | 'project_sliced'
  | 'project_too_large'
  | 'plate_missing'
  | 'plate_unknown_in_project'
  | 'colours_missing'
>;

export class ProjectError extends Error {
  readonly code: ProjectErrorCode;
  readonly detail: string | null;

  /** `cause`: for the log, never for a person. */
  constructor(code: ProjectErrorCode, detail: string | null = null, cause?: unknown) {
    super(detail ?? code, { cause });
    this.name = 'ProjectError';
    this.code = code;
    this.detail = detail;
  }
}

/**
 * The process that reads the project was told to stop, not by the bridge's own cancel: systemd tells every process of
 * the unit at once, so this one may be gone before the bridge's stop has reached the slicing. No fault of the file.
 */
export class ReadingStopped extends Error {
  constructor() {
    super('the process that reads the project was told to stop');
    this.name = 'ReadingStopped';
  }
}

export const invalid = (detail: string) => new ProjectError('project_invalid', detail);
export const unsupported = (detail: string) => new ProjectError('project_unsupported', detail);
export const tooLarge = (detail: string) => new ProjectError('project_too_large', detail);
