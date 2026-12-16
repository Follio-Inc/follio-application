import { beforeEach, describe, expect, it, vi } from 'vitest';

const { dbMock, refreshMock } = vi.hoisted(() => {
  const model = () => ({
    findFirst: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(async () => ({ id: 'item1' })),
    updateMany: vi.fn(),
    create: vi.fn(async () => ({ id: 'new1' })),
    createMany: vi.fn(),
    deleteMany: vi.fn(async () => ({ count: 1 })),
    aggregate: vi.fn(async () => ({ _max: { sortOrder: 2 } })),
  });
  const db = {
    profile: model(),
    workExperience: model(),
    education: model(),
    project: model(),
    skill: model(),
    $transaction: vi.fn(),
  };
  db.$transaction.mockImplementation(async (run: (tx: typeof db) => unknown) => run(db));
  return { dbMock: db, refreshMock: vi.fn() };
});

vi.mock('@/lib/db', () => ({ db: dbMock }));
vi.mock('@/lib/resume/schedule-refresh', () => ({ scheduleResumeRefresh: refreshMock }));
vi.mock('@/lib/ai-connector/resume-target', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai-connector/resume-target')>()),
  requireOwnedResume: vi.fn(async () => ({ resumeId: 'r1', title: 'My resume' })),
}));

import {
  DeleteResumeItemSchema,
  experienceData,
  headerUpdateData,
  planSkillChanges,
  projectData,
  SaveResumeItemSchema,
  SetResumeSkillsSchema,
  UpdateResumeHeaderSchema,
} from '@/lib/ai-connector/section-edits';
import {
  deleteConnectorResumeItem,
  saveConnectorResumeItem,
  setConnectorResumeSkills,
  updateConnectorResumeHeader,
} from '@/services/ai-connector.service';

const JOB = {
  company: 'Acme',
  role: 'Intern',
  location: '',
  startDate: '2025-06',
  endDate: '2025-08',
  isCurrent: false,
  bullets: ['Built a dashboard', '  ', 'Fixed bugs'],
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('input rules', () => {
  it('needs at least one header field', () => {
    expect(UpdateResumeHeaderSchema.safeParse({ resumeId: 'r1' }).success).toBe(false);
    expect(UpdateResumeHeaderSchema.safeParse({ resumeId: 'r1', headline: '' }).success).toBe(true);
  });

  it('checks the fields for the section that was named', () => {
    expect(
      SaveResumeItemSchema.safeParse({ resumeId: 'r1', section: 'experience', item: JOB }).success
    ).toBe(true);
    // A project's fields are not a role.
    expect(
      SaveResumeItemSchema.safeParse({
        resumeId: 'r1',
        section: 'experience',
        item: { title: 'X' },
      }).success
    ).toBe(false);
    expect(
      SaveResumeItemSchema.safeParse({ resumeId: 'r1', section: 'award', item: {} }).success
    ).toBe(false);
  });

  it('needs a valid start date on a role', () => {
    const result = SaveResumeItemSchema.safeParse({
      resumeId: 'r1',
      section: 'experience',
      item: { ...JOB, startDate: '' },
    });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain('Start date is required');
  });

  it('refuses a project link that is not a web link', () => {
    const result = SaveResumeItemSchema.safeParse({
      resumeId: 'r1',
      section: 'project',
      item: { title: 'X', url: 'javascript:alert(1)' },
    });
    expect(result.success).toBe(false);
  });

  it('uses the website’s bullet limit', () => {
    const result = SaveResumeItemSchema.safeParse({
      resumeId: 'r1',
      section: 'experience',
      item: { ...JOB, bullets: ['x'.repeat(501)] },
    });
    expect(result.success).toBe(false);
  });

  it('needs an itemId to delete', () => {
    expect(DeleteResumeItemSchema.safeParse({ resumeId: 'r1', section: 'project' }).success).toBe(
      false
    );
  });

  it('caps the skill list', () => {
    const skills = Array.from({ length: 101 }, (_, i) => `Skill ${i}`);
    expect(SetResumeSkillsSchema.safeParse({ resumeId: 'r1', skills }).success).toBe(false);
  });
});

describe('what gets written', () => {
  it('changes only the header fields that were sent, and clears empty ones', () => {
    expect(headerUpdateData({ resumeId: 'r1', headline: 'Engineer', location: '' })).toEqual({
      headline: 'Engineer',
      headlineSource: 'MANUAL',
      location: null,
      locationSource: 'MANUAL',
    });
  });

  it('rebuilds the builder’s rich-text bullets when the bullets change', () => {
    const data = experienceData(JOB, ['Old bullet']);
    expect(data.bullets).toEqual(['Built a dashboard', 'Fixed bugs']);
    expect(data.bulletsHtml).toContain('Built a dashboard');
    expect(data.location).toBeNull();
  });

  it('leaves the bullets (and their formatting) alone when they did not change', () => {
    const data = experienceData(JOB, ['Built a dashboard', 'Fixed bugs']);
    expect(data).not.toHaveProperty('bullets');
    expect(data).not.toHaveProperty('bulletsHtml');
  });

  it('drops the end date of a current role', () => {
    const data = experienceData({ ...JOB, isCurrent: true });
    expect(data).toMatchObject({ isCurrent: true, endDate: null });
  });

  it('adds https:// to a bare project link', () => {
    expect(projectData({ title: 'X', url: 'github.com/me/x' }).url).toBe('https://github.com/me/x');
  });

  it('plans skill changes without touching hidden skills', () => {
    const existing = [
      { id: 's1', name: 'Python', isVisible: true },
      { id: 's2', name: 'Java', isVisible: true },
      { id: 's3', name: 'Secret', isVisible: false },
      { id: 's4', name: 'Go', isVisible: false },
    ];
    expect(planSkillChanges(existing, ['python', 'React', 'Go', 'react'])).toEqual({
      remove: ['s2'],
      show: ['s4'],
      add: ['React'],
    });
  });
});

describe('section editing services', () => {
  it('saves the header and refreshes the resume', async () => {
    const result = await updateConnectorResumeHeader('u1', { resumeId: 'r1', headline: 'Eng' });
    expect(dbMock.profile.update).toHaveBeenCalledWith({
      where: { id: 'r1' },
      data: { headline: 'Eng', headlineSource: 'MANUAL' },
    });
    expect(refreshMock).toHaveBeenCalledWith('r1');
    expect(result.message).toContain('My resume');
  });

  it('adds a role at the end of the list', async () => {
    const input = SaveResumeItemSchema.parse({ resumeId: 'r1', section: 'experience', item: JOB });
    const result = await saveConnectorResumeItem('u1', input);
    expect(dbMock.workExperience.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ profileId: 'r1', sortOrder: 3, source: 'MANUAL' }),
      })
    );
    expect(result).toMatchObject({ itemId: 'new1', created: true });
  });

  it('edits a role only if it is on this resume', async () => {
    dbMock.workExperience.findFirst.mockResolvedValueOnce(null);
    const input = SaveResumeItemSchema.parse({
      resumeId: 'r1',
      section: 'experience',
      itemId: 'someone-elses',
      item: JOB,
    });
    await expect(saveConnectorResumeItem('u1', input)).rejects.toThrow(/not found/i);
    expect(dbMock.workExperience.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'someone-elses', profileId: 'r1' } })
    );
    expect(dbMock.workExperience.update).not.toHaveBeenCalled();
  });

  it('edits a school', async () => {
    dbMock.education.findFirst.mockResolvedValueOnce({ id: 'e1' });
    const input = SaveResumeItemSchema.parse({
      resumeId: 'r1',
      section: 'education',
      itemId: 'e1',
      item: { institution: 'USF', degree: '', endDate: '2026-05' },
    });
    const result = await saveConnectorResumeItem('u1', input);
    expect(dbMock.education.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'e1' },
        data: expect.objectContaining({ institution: 'USF', degree: null }),
      })
    );
    expect(result.created).toBe(false);
  });

  it('deletes only from this resume', async () => {
    await deleteConnectorResumeItem('u1', { resumeId: 'r1', section: 'project', itemId: 'p9' });
    expect(dbMock.project.deleteMany).toHaveBeenCalledWith({
      where: { id: 'p9', profileId: 'r1' },
    });
  });

  it('says not found when there was nothing to delete', async () => {
    dbMock.project.deleteMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      deleteConnectorResumeItem('u1', { resumeId: 'r1', section: 'project', itemId: 'p9' })
    ).rejects.toThrow(/not found/i);
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it('saves the skill list', async () => {
    dbMock.skill.findMany.mockResolvedValueOnce([
      { id: 's1', name: 'Python', isVisible: true, sortOrder: 0 },
      { id: 's2', name: 'Java', isVisible: true, sortOrder: 1 },
    ]);
    const result = await setConnectorResumeSkills('u1', {
      resumeId: 'r1',
      skills: ['Python', 'React'],
    });
    expect(dbMock.skill.deleteMany).toHaveBeenCalledWith({
      where: { profileId: 'r1', id: { in: ['s2'] } },
    });
    expect(dbMock.skill.createMany).toHaveBeenCalledWith({
      data: [{ profileId: 'r1', name: 'React', sortOrder: 2, source: 'MANUAL' }],
    });
    expect(result).toMatchObject({ added: 1, removed: 1 });
  });
});
