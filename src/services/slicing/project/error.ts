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

  constructor(code: ProjectErrorCode, detail: string | null = null) {
    super(detail ?? code);
    this.name = 'ProjectError';
    this.code = code;
    this.detail = detail;
  }
}

export const invalid = (detail: string) => new ProjectError('project_invalid', detail);
export const unsupported = (detail: string) => new ProjectError('project_unsupported', detail);
export const tooLarge = (detail: string) => new ProjectError('project_too_large', detail);
