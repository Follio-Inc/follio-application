import { describe, expect, it } from 'vitest';

import {
  chocolateBlocks,
  conciseMenuHtml,
  defaultConciseLayout,
  organizationBesideName,
  parseConciseLayout,
  resolveConciseLayout,
  serializeConciseLayout,
  toConcisePiece,
} from '@/lib/section-concise-layout';

describe('section concise layout', () => {
  it('defaults narrative sections off and credential sections to the chocolate-box', () => {
    expect(defaultConciseLayout('EXPERIENCE')).toBe('off');
    expect(defaultConciseLayout('EDUCATION')).toBe('off');
    expect(defaultConciseLayout('PROJECTS')).toBe('off');
    expect(defaultConciseLayout('CERTIFICATIONS')).toBe('chocolate');
    expect(defaultConciseLayout('AWARDS')).toBe('chocolate');
    expect(resolveConciseLayout(null, 'EDUCATION')).toBe('off');
    expect(resolveConciseLayout(undefined, 'CERTIFICATIONS')).toBe('chocolate');
  });

  it('lets an explicit choice override the section default', () => {
    expect(resolveConciseLayout('OFF', 'CERTIFICATIONS')).toBe('off');
    expect(resolveConciseLayout('pills', 'EXPERIENCE')).toBe('pills');
    expect(parseConciseLayout('chocolate-box')).toBe('chocolate');
    expect(parseConciseLayout('nope')).toBeNull();
    expect(serializeConciseLayout('off')).toBe('OFF');
    expect(serializeConciseLayout('chocolate')).toBe('CHOCOLATE');
  });

  it('names a certificate by its credential and issuer', () => {
    expect(
      toConcisePiece('CERTIFICATIONS', {
        id: 'c1',
        name: 'CKAD',
        issuer: 'CNCF',
        credentialUrl: 'https://example.com/ckad',
      })
    ).toEqual({
      id: 'c1',
      label: 'CKAD',
      note: 'CNCF',
      href: 'https://example.com/ckad',
    });
  });

  it('uses the degree as the education name and the school as the note', () => {
    expect(
      toConcisePiece('EDUCATION', {
        id: 'e1',
        degree: 'B.S.',
        fieldOfStudy: 'Computer Science',
        institution: 'MIT',
      })
    ).toMatchObject({ label: 'B.S. in Computer Science', note: 'MIT' });
  });

  it('heads a chocolate-box only when an organization is shared', () => {
    const blocks = chocolateBlocks([
      { id: 'a', label: 'Solutions Architect', note: 'Amazon' },
      { id: 'b', label: 'CKAD', note: 'CNCF' },
      { id: 'c', label: 'Cloud Practitioner', note: 'Amazon' },
    ]);
    expect(blocks).toEqual([
      {
        kind: 'tray',
        id: 'a',
        org: 'Amazon',
        pieces: [
          { id: 'a', label: 'Solutions Architect', note: 'Amazon' },
          { id: 'c', label: 'Cloud Practitioner', note: 'Amazon' },
        ],
      },
      {
        kind: 'line',
        id: 'b',
        pieces: [{ id: 'b', label: 'CKAD', note: 'CNCF' }],
      },
    ]);
  });

  it('hides an organization that is blank, repeated, or already a heading', () => {
    expect(organizationBesideName('CKAD', 'CNCF')).toBe('CNCF');
    expect(organizationBesideName('CKAD', 'CKAD')).toBeNull();
    expect(organizationBesideName('CKAD', '  ')).toBeNull();
    expect(organizationBesideName('CKAD', 'CNCF', true)).toBeNull();
  });

  it('writes the chocolate-box as trays of names', () => {
    const html = conciseMenuHtml(
      [
        { id: 'a', label: 'Solutions Architect', note: 'Amazon', href: 'https://example.com/a' },
        { id: 'b', label: 'Cloud Practitioner', note: 'Amazon' },
        { id: 'c', label: '<CKAD>', note: 'CNCF' },
      ],
      'chocolate'
    );
    expect(html).toContain('resume-concise-tray-name');
    expect(html).toContain('>Amazon</p>');
    expect(html).toContain(
      'Solutions Architect</a></span>\u2003\u2003<span class="resume-concise-piece">Cloud Practitioner'
    );
    expect(html).not.toContain('— Amazon');
    expect(html).toContain('&lt;CKAD&gt;<span class="resume-concise-note"> — CNCF</span>');
    expect(html).not.toContain('resume-concise-tray-justified');
    expect(html).toContain('href="https://example.com/a"');
    expect(html).not.toContain('<CKAD>');
  });

  it('justifies a chocolate-box row once it has enough names', () => {
    const html = conciseMenuHtml(
      [
        { id: 'a', label: 'One', note: 'Amazon' },
        { id: 'b', label: 'Two', note: 'Amazon' },
        { id: 'c', label: 'Three', note: 'Amazon' },
      ],
      'chocolate'
    );
    expect(html).toContain('resume-concise-tray-justified');
    expect(html).toContain('>Amazon</p>');
    expect(html).toContain('One</span>\u2003\u2003<span class="resume-concise-piece">Two');
    expect(html).not.toContain('— Amazon');
    expect(html).not.toContain(' · ');
  });

  it('writes a vertical line with the organization and a pill without it in the label', () => {
    const pieces = [{ id: 'a', label: 'Engineer', note: 'Google' }];
    expect(conciseMenuHtml(pieces, 'vertical')).toContain('Engineer');
    expect(conciseMenuHtml(pieces, 'vertical')).toContain('— Google');
    const pills = conciseMenuHtml(pieces, 'pills');
    expect(pills).toContain('resume-concise-pill');
    expect(pills).toContain('Engineer');
    expect(pills).toContain('— Google');
    expect(pills).not.toContain('title=');
    expect(conciseMenuHtml(pieces, 'horizontal')).toBe(
      '<p class="resume-concise resume-concise-horizontal">Engineer<span class="resume-concise-note"> — Google</span></p>'
    );
    expect(conciseMenuHtml([{ id: 'a', label: 'PMP', note: 'PMP' }], 'vertical')).toBe(
      '<div class="resume-concise resume-concise-vertical"><p class="resume-concise-line">PMP</p></div>'
    );
  });
});
