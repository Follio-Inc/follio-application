import { LinkType, type Prisma } from '@prisma/client';
import { z } from 'zod';

import { parseFlexibleDate } from '@/lib/ai-connector/dates';

/**
 * The import_resume tool: the assistant reads a resume file the user shared and passes what it
 * found here, in the same shape as the website's resume import (NormalizedResumeData in
 * services/import/resume-ai.service.ts). The server turns it into a new resume.
 */

export const RESUME_IMPORT_LIMITS = {
  experiences: 30,
  bullets: 20,
  educations: 15,
  projects: 30,
  skills: 100,
  links: 15,
  certifications: 30,
} as const;

const DATE_HINT = 'Use YYYY-MM, YYYY-MM-DD or YYYY, as written on the resume.';

/** Words resumes use for "still doing this". They mean no end date, not a date. */
const PRESENT_WORDS = /^(present|current|now|ongoing|today)$/i;

const text = (max: number) => z.string().trim().max(max);
const optionalText = (max: number) =>
  text(max)
    .optional()
    .transform((value) => value || undefined);

function isValidDate(value: string): boolean {
  return parseFlexibleDate(value) !== null;
}

const optionalDate = text(40)
  .optional()
  .transform((value) => value || undefined)
  .refine((value) => value === undefined || PRESENT_WORDS.test(value) || isValidDate(value), {
    message: `Not a valid date. ${DATE_HINT}`,
  });

/**
 * Accepts the way resumes print links ("github.com/name") and adds https://. Only http and
 * https links are kept, so nothing like javascript: reaches the resume page.
 */
export function normalizeResumeUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (!url.hostname.includes('.')) return null;
    return url.toString();
  } catch {
    return null;
  }
}

const optionalUrl = text(500)
  .optional()
  .transform((value, ctx) => {
    if (!value) return undefined;
    const url = normalizeResumeUrl(value);
    if (!url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Not a valid web link.' });
      return z.NEVER;
    }
    return url;
  });

const ExperienceSchema = z.object({
  company: text(100).min(1),
  role: text(100).min(1),
  location: optionalText(100),
  startDate: text(40)
    .min(1, `Every role needs a start date. ${DATE_HINT} If the resume has none, ask the user.`)
    .refine(isValidDate, { message: `Not a valid date. ${DATE_HINT}` }),
  endDate: optionalDate,
  isCurrent: z.boolean().optional(),
  bullets: z.array(text(1000)).max(RESUME_IMPORT_LIMITS.bullets).optional(),
});

const EducationSchema = z.object({
  institution: text(150).min(1),
  degree: optionalText(150),
  fieldOfStudy: optionalText(150),
  location: optionalText(100),
  startDate: optionalDate,
  endDate: optionalDate,
  gpa: optionalText(20),
});

const ProjectSchema = z.object({
  name: text(100).min(1),
  description: optionalText(2000),
  url: optionalUrl,
  technologies: z.array(text(50).min(1)).max(30).optional(),
  startDate: optionalDate,
  endDate: optionalDate,
});

const LinkSchema = z.object({
  type: z.nativeEnum(LinkType).optional(),
  url: text(500).transform((value, ctx) => {
    const url = normalizeResumeUrl(value);
    if (!url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Not a valid web link.' });
      return z.NEVER;
    }
    return url;
  }),
  label: optionalText(100),
});

const CertificationSchema = z.object({
  name: text(150).min(1),
  issuer: optionalText(150),
  date: optionalDate,
});

export const ImportResumeSchema = z
  .object({
    title: text(120).min(1).optional(),
    profile: z
      .object({
        firstName: optionalText(60),
        middleName: optionalText(60),
        lastName: optionalText(60),
        headline: optionalText(200),
        summary: optionalText(5000),
        location: optionalText(100),
      })
      .optional(),
    contactInfo: z
      .object({
        email: z
          .string()
          .trim()
          .max(254)
          .optional()
          .transform((value) => value || undefined)
          .refine((value) => value === undefined || z.string().email().safeParse(value).success, {
            message: 'Not a valid email address.',
          }),
        phone: optionalText(40),
      })
      .optional(),
    experiences: z.array(ExperienceSchema).max(RESUME_IMPORT_LIMITS.experiences).optional(),
    educations: z.array(EducationSchema).max(RESUME_IMPORT_LIMITS.educations).optional(),
    projects: z.array(ProjectSchema).max(RESUME_IMPORT_LIMITS.projects).optional(),
    skills: z.array(text(60).min(1)).max(RESUME_IMPORT_LIMITS.skills).optional(),
    links: z.array(LinkSchema).max(RESUME_IMPORT_LIMITS.links).optional(),
    certifications: z
      .array(CertificationSchema)
      .max(RESUME_IMPORT_LIMITS.certifications)
      .optional(),
  })
  .refine(
    (value) =>
      Boolean(
        value.profile?.firstName ||
        value.profile?.lastName ||
        value.experiences?.length ||
        value.educations?.length ||
        value.projects?.length
      ),
    {
      message:
        'Nothing to import. Pass at least a name, a role, a school or a project read from the resume.',
    }
  );

export type ImportResumeInput = z.infer<typeof ImportResumeSchema>;

/** Guess the link type from its address when the assistant did not say. */
export function linkTypeFor(url: string, type?: LinkType): LinkType {
  if (type) return type;
  const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  const byHost: Array<[string, LinkType]> = [
    ['github.com', LinkType.GITHUB],
    ['linkedin.com', LinkType.LINKEDIN],
    ['twitter.com', LinkType.TWITTER],
    ['x.com', LinkType.TWITTER],
    ['dribbble.com', LinkType.DRIBBBLE],
    ['behance.net', LinkType.BEHANCE],
    ['youtube.com', LinkType.YOUTUBE],
    ['medium.com', LinkType.MEDIUM],
    ['substack.com', LinkType.SUBSTACK],
    ['hashnode.dev', LinkType.HASHNODE],
    ['dev.to', LinkType.DEVTO],
  ];
  const match = byHost.find(([domain]) => host === domain || host.endsWith(`.${domain}`));
  return match ? match[1] : LinkType.OTHER;
}

function dateOrNull(value: string | undefined): Date | null {
  if (!value || PRESENT_WORDS.test(value)) return null;
  return parseFlexibleDate(value);
}

/** "Present" as an end date, or no end date with isCurrent, both mean the role is ongoing. */
function currentDates(endDate: string | undefined, isCurrent: boolean | undefined) {
  const ongoing = isCurrent === true || (endDate !== undefined && PRESENT_WORDS.test(endDate));
  return { isCurrent: ongoing, endDate: ongoing ? null : dateOrNull(endDate) };
}

/** Skill names once each, ignoring case (the database allows one skill per name per resume). */
export function uniqueSkills(skills: string[]): string[] {
  const seen = new Set<string>();
  return skills.filter((skill) => {
    const key = skill.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface ImportedCounts {
  experiences: number;
  educations: number;
  projects: number;
  skills: number;
  links: number;
  certifications: number;
}

/**
 * Writes the imported content into a resume that was just created (blank, with its default
 * sections and an empty contact row). Runs inside createResume's transaction. Everything is
 * marked as coming from a resume, like the website's import.
 */
export async function writeImportedResume(
  tx: Prisma.TransactionClient,
  profileId: string,
  input: ImportResumeInput
): Promise<ImportedCounts> {
  const profile = input.profile ?? {};
  await tx.profile.update({
    where: { id: profileId },
    data: {
      ...(profile.firstName ? { firstName: profile.firstName, firstNameSource: 'RESUME' } : {}),
      ...(profile.middleName ? { middleName: profile.middleName, middleNameSource: 'RESUME' } : {}),
      ...(profile.lastName ? { lastName: profile.lastName, lastNameSource: 'RESUME' } : {}),
      ...(profile.headline ? { headline: profile.headline, headlineSource: 'RESUME' } : {}),
      ...(profile.summary ? { summary: profile.summary, summarySource: 'RESUME' } : {}),
      ...(profile.location ? { location: profile.location, locationSource: 'RESUME' } : {}),
    },
  });

  const contact = input.contactInfo ?? {};
  if (contact.email || contact.phone) {
    await tx.contactInfo.update({
      where: { profileId },
      data: {
        ...(contact.email ? { email: contact.email.toLowerCase(), emailSource: 'RESUME' } : {}),
        ...(contact.phone ? { phone: contact.phone, phoneSource: 'RESUME' } : {}),
      },
    });
  }

  const experiences = input.experiences ?? [];
  if (experiences.length > 0) {
    await tx.workExperience.createMany({
      data: experiences.map((exp, index) => ({
        profileId,
        company: exp.company,
        role: exp.role,
        location: exp.location,
        // The schema already checked this date.
        startDate: parseFlexibleDate(exp.startDate) as Date,
        ...currentDates(exp.endDate, exp.isCurrent),
        bullets: (exp.bullets ?? []).filter(Boolean),
        sortOrder: index,
        source: 'RESUME',
      })),
    });
  }

  const educations = input.educations ?? [];
  if (educations.length > 0) {
    await tx.education.createMany({
      data: educations.map((edu, index) => ({
        profileId,
        institution: edu.institution,
        degree: edu.degree,
        fieldOfStudy: edu.fieldOfStudy,
        location: edu.location,
        startDate: dateOrNull(edu.startDate),
        ...currentDates(edu.endDate, undefined),
        gpa: edu.gpa,
        sortOrder: index,
        source: 'RESUME',
      })),
    });
  }

  const projects = input.projects ?? [];
  if (projects.length > 0) {
    await tx.project.createMany({
      data: projects.map((project, index) => ({
        profileId,
        title: project.name,
        description: project.description,
        url: project.url,
        techStack: project.technologies ?? [],
        startDate: dateOrNull(project.startDate),
        ...currentDates(project.endDate, undefined),
        sortOrder: index,
        source: 'RESUME',
      })),
    });
  }

  const skills = uniqueSkills(input.skills ?? []);
  if (skills.length > 0) {
    await tx.skill.createMany({
      data: skills.map((name, index) => ({ profileId, name, sortOrder: index, source: 'RESUME' })),
    });
  }

  const seenUrls = new Set<string>();
  const links = (input.links ?? []).filter((link) => {
    if (seenUrls.has(link.url)) return false;
    seenUrls.add(link.url);
    return true;
  });
  if (links.length > 0) {
    await tx.link.createMany({
      data: links.map((link, index) => ({
        profileId,
        type: linkTypeFor(link.url, link.type),
        url: link.url,
        label: link.label,
        sortOrder: index,
        source: 'RESUME',
      })),
    });
  }

  const certifications = input.certifications ?? [];
  if (certifications.length > 0) {
    await tx.certification.createMany({
      data: certifications.map((cert, index) => ({
        profileId,
        name: cert.name,
        // Required by the database. Left empty rather than made up when the resume has none.
        issuer: cert.issuer ?? '',
        issueDate: dateOrNull(cert.date),
        sortOrder: index,
        source: 'RESUME',
      })),
    });
  }

  return {
    experiences: experiences.length,
    educations: educations.length,
    projects: projects.length,
    skills: skills.length,
    links: links.length,
    certifications: certifications.length,
  };
}
