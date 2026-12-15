import { beforeEach, describe, expect, it, vi } from 'vitest';

const { createResumeMock, findUserMock } = vi.hoisted(() => ({
  createResumeMock: vi.fn(),
  findUserMock: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: { user: { findUnique: findUserMock } },
}));

vi.mock('@/services/resume-library.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/resume-library.service')>()),
  createResume: createResumeMock,
}));

import type { Prisma } from '@prisma/client';

import {
  ImportResumeSchema,
  linkTypeFor,
  normalizeResumeUrl,
  uniqueSkills,
  writeImportedResume,
} from '@/lib/ai-connector/resume-import';
import { importConnectorResume } from '@/services/ai-connector.service';

/** A transaction stand-in that records every write. */
function fakeTx() {
  const calls: Record<string, unknown[]> = {};
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_target, method: string) => async (args: unknown) => {
          (calls[`${name}.${method}`] ??= []).push(args);
          return {};
        },
      }
    );
  const tx = new Proxy({}, { get: (_t, name: string) => model(name) });
  return { tx: tx as unknown as Prisma.TransactionClient, calls };
}

function created(calls: Record<string, unknown[]>, key: string) {
  return (calls[key]?.[0] as { data: Array<Record<string, unknown>> } | undefined)?.data ?? [];
}

const SAMPLE = {
  title: 'My resume',
  profile: { firstName: 'Ada', lastName: 'Lovelace', headline: 'Engineer', location: 'London' },
  contactInfo: { email: 'Ada@Example.com', phone: '555-0100' },
  experiences: [
    {
      company: 'Analytical Engines',
      role: 'Programmer',
      startDate: '2024-01',
      endDate: 'Present',
      bullets: ['Wrote the first program', ''],
    },
    { company: 'Mill Co', role: 'Intern', startDate: 'Jun 2023', endDate: '2023-08' },
  ],
  educations: [{ institution: 'USF', degree: 'B.S.', fieldOfStudy: 'CS', endDate: '2026-05' }],
  projects: [{ name: 'Follio', url: 'follio.com', technologies: ['Next.js'] }],
  skills: ['Python', 'python', 'React'],
  links: [{ url: 'github.com/ada' }, { url: 'https://github.com/ada' }],
  certifications: [{ name: 'AWS Cloud Practitioner' }],
};

describe('ImportResumeSchema', () => {
  it('accepts a full resume', () => {
    expect(ImportResumeSchema.safeParse(SAMPLE).success).toBe(true);
  });

  it('refuses an empty import', () => {
    const result = ImportResumeSchema.safeParse({ title: 'Nothing', skills: ['Python'] });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain('Nothing to import');
  });

  it('needs a start date on every role and says to ask the user', () => {
    const result = ImportResumeSchema.safeParse({
      experiences: [{ company: 'A', role: 'B', startDate: '' }],
    });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain('ask the user');
  });

  it('refuses a date it cannot read', () => {
    const result = ImportResumeSchema.safeParse({
      experiences: [{ company: 'A', role: 'B', startDate: 'sometime' }],
    });
    expect(result.success).toBe(false);
  });

  it('refuses links that are not web links', () => {
    const result = ImportResumeSchema.safeParse({
      profile: { firstName: 'A' },
      links: [{ url: 'javascript:alert(1)' }],
    });
    expect(result.success).toBe(false);
  });

  it('refuses a bad email', () => {
    const result = ImportResumeSchema.safeParse({
      profile: { firstName: 'A' },
      contactInfo: { email: 'not-an-email' },
    });
    expect(result.success).toBe(false);
  });

  it('caps the number of roles', () => {
    const experiences = Array.from({ length: 31 }, () => ({
      company: 'A',
      role: 'B',
      startDate: '2020',
    }));
    expect(ImportResumeSchema.safeParse({ experiences }).success).toBe(false);
  });
});

describe('link helpers', () => {
  it('adds https:// to links printed without it', () => {
    expect(normalizeResumeUrl('github.com/ada')).toBe('https://github.com/ada');
  });

  it('keeps only http and https', () => {
    expect(normalizeResumeUrl('ftp://example.com')).toBeNull();
    expect(normalizeResumeUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeResumeUrl('localhost')).toBeNull();
  });

  it('guesses the link type from the address', () => {
    expect(linkTypeFor('https://www.linkedin.com/in/ada')).toBe('LINKEDIN');
    expect(linkTypeFor('https://github.com/ada')).toBe('GITHUB');
    expect(linkTypeFor('https://ada.dev')).toBe('OTHER');
    expect(linkTypeFor('https://ada.dev', 'PORTFOLIO')).toBe('PORTFOLIO');
  });

  it('keeps each skill once, ignoring case', () => {
    expect(uniqueSkills(['Python', 'python', 'React'])).toEqual(['Python', 'React']);
  });
});

describe('writeImportedResume', () => {
  it('writes every section, marked as from a resume, in the resume’s order', async () => {
    const { tx, calls } = fakeTx();
    const input = ImportResumeSchema.parse(SAMPLE);
    const counts = await writeImportedResume(tx, 'r1', input);

    expect(counts).toEqual({
      experiences: 2,
      educations: 1,
      projects: 1,
      skills: 2,
      links: 1,
      certifications: 1,
    });

    expect(calls['profile.update'][0]).toMatchObject({
      where: { id: 'r1' },
      data: { firstName: 'Ada', firstNameSource: 'RESUME', headline: 'Engineer' },
    });
    expect(calls['contactInfo.update'][0]).toMatchObject({
      data: { email: 'ada@example.com', phone: '555-0100' },
    });

    const [current, past] = created(calls, 'workExperience.createMany');
    expect(current).toMatchObject({
      profileId: 'r1',
      isCurrent: true,
      endDate: null,
      sortOrder: 0,
      source: 'RESUME',
      bullets: ['Wrote the first program'],
    });
    expect((current.startDate as Date).toISOString()).toBe('2024-01-01T00:00:00.000Z');
    expect(past).toMatchObject({ isCurrent: false, sortOrder: 1 });
    expect(past.endDate).toBeInstanceOf(Date);

    expect(created(calls, 'project.createMany')[0]).toMatchObject({
      title: 'Follio',
      url: 'https://follio.com/',
      techStack: ['Next.js'],
    });
    expect(created(calls, 'link.createMany')).toEqual([
      expect.objectContaining({ type: 'GITHUB', url: 'https://github.com/ada' }),
    ]);
    expect(created(calls, 'certification.createMany')[0]).toMatchObject({ issuer: '' });
  });

  it('writes nothing for sections the resume does not have', async () => {
    const { tx, calls } = fakeTx();
    await writeImportedResume(tx, 'r1', ImportResumeSchema.parse({ profile: { firstName: 'A' } }));
    expect(Object.keys(calls)).toEqual(['profile.update']);
  });
});

describe('importConnectorResume', () => {
  beforeEach(() => {
    createResumeMock.mockReset();
    findUserMock.mockReset();
    findUserMock.mockResolvedValue({ id: 'u1', email: 'ada@example.com' });
  });

  it('creates a new, inactive resume and fills it in the same transaction', async () => {
    const { tx, calls } = fakeTx();
    createResumeMock.mockImplementation(async (options) => {
      await options.populate(tx, 'r9');
      return { id: 'r9', handle: 'ada', resumeTitle: options.title };
    });

    const result = await importConnectorResume('u1', ImportResumeSchema.parse(SAMPLE));

    expect(createResumeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u1',
        strategy: 'BLANK',
        title: 'My resume',
        activate: false,
      })
    );
    expect(calls['workExperience.createMany']).toHaveLength(1);
    expect(result).toMatchObject({
      resumeId: 'r9',
      title: 'My resume',
      imported: { experiences: 2, skills: 2 },
    });
  });

  it('names the resume "Imported resume" when no title is given', async () => {
    createResumeMock.mockResolvedValue({ id: 'r9', handle: 'ada', resumeTitle: 'Imported resume' });
    await importConnectorResume('u1', ImportResumeSchema.parse({ profile: { firstName: 'A' } }));
    expect(createResumeMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Imported resume' })
    );
  });
});
