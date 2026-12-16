import type { Prisma } from '@prisma/client';
import { z } from 'zod';

import { parseFlexibleDate } from '@/lib/ai-connector/dates';
import { normalizeResumeUrl } from '@/lib/ai-connector/resume-import';
import { ResumeRefSchema } from '@/lib/ai-connector/resume-target';
import { bulletsToHtml } from '@/lib/html-utils';
import { normalizeCurrentDates } from '@/lib/validations';

/**
 * Section editing in the Follio MCP App (lib/mcp/apps/resume-list-view.ts). The app's Edit forms
 * call these tools when the user clicks Save; the tools are app-only, so claude.ai doesn't offer
 * them to the model. Limits match the website's own rules (lib/validations.ts), so anything saved
 * here can also be saved in the Follio builder.
 */

export const RESUME_SECTIONS = ['experience', 'education', 'project'] as const;
export type ResumeSection = (typeof RESUME_SECTIONS)[number];

export const MAX_SKILLS = 100;
const DATE_HINT = 'Use YYYY-MM.';

/** Text the user can clear: an empty box saves as empty (null), not as "". */
const clearable = (max: number) => z.string().trim().max(max).optional();

const date = z
  .string()
  .trim()
  .max(40)
  .optional()
  .refine((value) => !value || parseFlexibleDate(value) !== null, {
    message: `Not a valid date. ${DATE_HINT}`,
  });

const webLink = z
  .string()
  .trim()
  .max(500)
  .optional()
  .refine((value) => !value || normalizeResumeUrl(value) !== null, {
    message: 'Not a valid web link.',
  });

// ── Header and summary ───────────────────────────────────

export const UpdateResumeHeaderSchema = ResumeRefSchema.extend({
  firstName: clearable(60),
  middleName: clearable(60),
  lastName: clearable(60),
  headline: clearable(200),
  location: clearable(100),
  summary: clearable(5000),
}).refine(
  (value) =>
    ['firstName', 'middleName', 'lastName', 'headline', 'location', 'summary'].some(
      (key) => value[key as keyof typeof value] !== undefined
    ),
  { message: 'Nothing to save. Pass at least one field.' }
);

export type UpdateResumeHeaderInput = z.infer<typeof UpdateResumeHeaderSchema>;

const HEADER_FIELDS = [
  'firstName',
  'middleName',
  'lastName',
  'headline',
  'location',
  'summary',
] as const;

/** Only the fields that were sent change. Marked MANUAL: the user typed them. */
export function headerUpdateData(input: UpdateResumeHeaderInput): Prisma.ProfileUpdateInput {
  const data: Record<string, string | null> = {};
  for (const field of HEADER_FIELDS) {
    const value = input[field];
    if (value === undefined) continue;
    data[field] = value || null;
    data[`${field}Source`] = 'MANUAL';
  }
  return data as Prisma.ProfileUpdateInput;
}

// ── Roles, schools and projects ──────────────────────────

const ExperienceFields = z.object({
  company: z.string().trim().min(1, 'Company is required.').max(100),
  role: z.string().trim().min(1, 'Role is required.').max(100),
  location: clearable(100),
  startDate: z
    .string()
    .trim()
    .min(1, 'Start date is required.')
    .refine((value) => !value || parseFlexibleDate(value) !== null, {
      message: `Not a valid start date. ${DATE_HINT}`,
    }),
  endDate: date,
  isCurrent: z.boolean().optional(),
  bullets: z.array(z.string().trim().max(500)).max(20).optional(),
});

const EducationFields = z.object({
  institution: z.string().trim().min(1, 'School is required.').max(100),
  degree: clearable(100),
  fieldOfStudy: clearable(100),
  startDate: date,
  endDate: date,
  isCurrent: z.boolean().optional(),
});

const ProjectFields = z.object({
  title: z.string().trim().min(1, 'Project name is required.').max(200),
  description: clearable(15000),
  url: webLink,
  techStack: z.array(z.string().trim().min(1).max(50)).max(30).optional(),
  highlights: z.array(z.string().trim().max(200)).max(10).optional(),
});

const itemId = z.string().trim().min(1).max(100).optional();

export const SaveResumeItemSchema = z.discriminatedUnion('section', [
  ResumeRefSchema.extend({ section: z.literal('experience'), itemId, item: ExperienceFields }),
  ResumeRefSchema.extend({ section: z.literal('education'), itemId, item: EducationFields }),
  ResumeRefSchema.extend({ section: z.literal('project'), itemId, item: ProjectFields }),
]);

export type SaveResumeItemInput = z.infer<typeof SaveResumeItemSchema>;
export type ExperienceFieldsInput = z.infer<typeof ExperienceFields>;
export type EducationFieldsInput = z.infer<typeof EducationFields>;
export type ProjectFieldsInput = z.infer<typeof ProjectFields>;

export const DeleteResumeItemSchema = ResumeRefSchema.extend({
  section: z.enum(RESUME_SECTIONS),
  itemId: z.string().trim().min(1, 'Pass the itemId of the entry to delete.').max(100),
});

export type DeleteResumeItemInput = z.infer<typeof DeleteResumeItemSchema>;

function dateOrNull(value: string | undefined): Date | null {
  return value ? parseFlexibleDate(value) : null;
}

/** "Current" wins over an end date, like the builder (normalizeCurrentDates). */
function currentDates(endDate: string | undefined, isCurrent: boolean | undefined) {
  const normalized = normalizeCurrentDates({
    isCurrent: isCurrent ?? false,
    endDate: dateOrNull(endDate),
  });
  return { isCurrent: normalized.isCurrent ?? false, endDate: normalized.endDate };
}

function cleanLines(lines: string[] | undefined): string[] {
  return (lines ?? []).map((line) => line.trim()).filter(Boolean);
}

function sameLines(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((line, index) => line === b[index]);
}

/**
 * The columns to write for a role. The builder shows `bulletsHtml` (its rich-text copy) when it
 * has one, so when the bullets change it is rebuilt with the builder's own bulletsToHtml.
 * Unchanged bullets are left alone, so formatting made in the builder isn't lost.
 */
export function experienceData(item: ExperienceFieldsInput, previousBullets?: string[]) {
  const bullets = cleanLines(item.bullets);
  const bulletsChanged = previousBullets === undefined || !sameLines(bullets, previousBullets);
  return {
    company: item.company,
    role: item.role,
    location: item.location || null,
    startDate: parseFlexibleDate(item.startDate) as Date,
    ...currentDates(item.endDate, item.isCurrent),
    ...(bulletsChanged
      ? { bullets, bulletsHtml: bullets.length ? bulletsToHtml(bullets) : null }
      : {}),
  };
}

export function educationData(item: EducationFieldsInput) {
  return {
    institution: item.institution,
    degree: item.degree || null,
    fieldOfStudy: item.fieldOfStudy || null,
    startDate: dateOrNull(item.startDate),
    ...currentDates(item.endDate, item.isCurrent),
  };
}

export function projectData(item: ProjectFieldsInput) {
  return {
    title: item.title,
    description: item.description || null,
    url: item.url ? normalizeResumeUrl(item.url) : null,
    techStack: cleanLines(item.techStack),
    highlights: cleanLines(item.highlights),
  };
}

// ── Skills ───────────────────────────────────────────────

export const SetResumeSkillsSchema = ResumeRefSchema.extend({
  skills: z
    .array(z.string().trim().min(1).max(50, 'Each skill can be at most 50 characters.'))
    .max(MAX_SKILLS, `At most ${MAX_SKILLS} skills.`),
});

export type SetResumeSkillsInput = z.infer<typeof SetResumeSkillsSchema>;

export interface SkillRow {
  id: string;
  name: string;
  isVisible: boolean;
}

/**
 * What to change so the resume's visible skills match the list the user saved. Hidden skills
 * aren't shown in the app, so they are never deleted; a hidden skill the user types again is
 * shown again instead of being added twice (the database allows one per name).
 */
export function planSkillChanges(existing: SkillRow[], wanted: string[]) {
  const wantedByKey = new Map<string, string>();
  for (const name of wanted) {
    const key = name.toLowerCase();
    if (!wantedByKey.has(key)) wantedByKey.set(key, name);
  }

  const remove = existing
    .filter((skill) => skill.isVisible && !wantedByKey.has(skill.name.toLowerCase()))
    .map((skill) => skill.id);

  const existingByKey = new Map(existing.map((skill) => [skill.name.toLowerCase(), skill]));
  const show: string[] = [];
  const add: string[] = [];
  for (const [key, name] of wantedByKey) {
    const found = existingByKey.get(key);
    if (!found) add.push(name);
    else if (!found.isVisible) show.push(found.id);
  }
  return { remove, show, add };
}
