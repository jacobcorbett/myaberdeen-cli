export interface Config {
  stateDir: string;
  configPath: string;
  databasePath: string;
  profileDir: string;
  chromePath: string;
  downloadDir: string;
  vaultRoot: string | null;
  baseUrl: string;
  academicStartYear?: number;
  freshnessMinutes?: number;
  deepCheckHours?: number;
  pdftotext?: string;
  profiles?: Record<string, string[]>;
  currentProfileOwner?: string;
  profileCodes?: Record<string, string[]>;
  courseAliases?: Record<string, string>;
  courseDirectories?: Record<string, string>;
  panoptoFolders?: Record<string, string[]>;
}

export interface Course {
  id: string;
  courseId?: string;
  externalId?: string;
  name?: string;
  termId?: string;
  isAvailable?: boolean;
  availability?: { available?: string | boolean };
  effectiveAvailability?: { available?: string | boolean };
}

export interface CourseRow {
  id: string;
  course_code: string | null;
  name: string | null;
  term_id: string | null;
  term_name: string | null;
  available: 0 | 1 | null;
  synced_at: string;
  json: string;
}

export type Section = 'content' | 'announcements' | 'grades' | 'schedule' | 'messages'
  | 'discussions' | 'assessment-reviews' | 'roster' | 'files' | 'panopto' | 'panopto-linked';

export type SectionStatus = 'running' | 'completed' | 'partial' | 'limited'
  | 'unavailable' | 'authentication-required' | 'cancelled';
export type RunOutcome = 'completed' | 'partial' | 'limited' | 'authentication-required'
  | 'cancelled' | 'interrupted' | 'failed';

export interface SectionRow {
  run_id: number;
  course_id: string;
  section: Section;
  status: SectionStatus;
  checked_at: string;
}

export interface JsonReader {
  getJson(route: string): Promise<unknown>;
}

export interface FileValidators {
  etag?: string | null;
  lastModified?: string | null;
}

export type BinaryResponse = FileValidators & (
  | { notModified: true; body?: never }
  | { notModified?: false; body: Buffer; contentType: string; disposition?: string; finalUrl?: string }
);

export interface BinaryReader {
  getBinary(route: string, validators?: FileValidators): Promise<BinaryResponse>;
}

export type Progress = (message: string) => void;
