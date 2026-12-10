/**
 * Concise menu layouts for every entry section.
 *
 * Null in the database means "use the section default":
 *   certifications and awards → chocolate-box
 *   experience, education, and the other narrative sections → off
 *
 * An explicit value always wins, so a certification section can be turned off
 * and an experience section can be turned on. The four layouts are the same
 * everywhere. Dates, bullets, and descriptions stay off the menu.
 *
 *   off         — full entries
 *   vertical    — one line per entry, with the organization after the name
 *   horizontal  — names on one line, separated by a middot
 *   pills       — each name in a pill
 *   chocolate   — organization as the tray, names side by side underneath
 */

import { escapeHtml } from '@/lib/html-utils';

export const CONCISE_LAYOUT_SECTION_TYPES = new Set([
  'EXPERIENCE',
  'EDUCATION',
  'PROJECTS',
  'AWARDS',
  'CERTIFICATIONS',
  'VOLUNTEERING',
  'PUBLICATIONS',
  'CUSTOM',
]);

const CONCISE_ON_BY_DEFAULT = new Set(['CERTIFICATIONS', 'AWARDS']);

export type ConciseLayout = 'off' | 'vertical' | 'horizontal' | 'pills' | 'chocolate';

export type ConciseLayoutStored = 'OFF' | 'VERTICAL' | 'HORIZONTAL' | 'PILLS' | 'CHOCOLATE';

export interface ConcisePiece {
  id: string;
  label: string;
  note?: string | null;
  href?: string | null;
}

export interface ConciseSource {
  id: string;
  role?: string | null;
  company?: string | null;
  companyUrl?: string | null;
  institution?: string | null;
  institutionUrl?: string | null;
  degree?: string | null;
  fieldOfStudy?: string | null;
  title?: string | null;
  name?: string | null;
  issuer?: string | null;
  credentialUrl?: string | null;
  url?: string | null;
  repoUrl?: string | null;
  subtitle?: string | null;
  organization?: string | null;
  publisher?: string | null;
}

export interface ConciseCaption {
  name: string;
  /** Organization, when it adds a fact the name does not already say. */
  org: string | null;
}

export interface ChocolateTrayBlock {
  kind: 'tray';
  id: string;
  org: string;
  pieces: ConcisePiece[];
}

export interface ChocolateLineBlock {
  kind: 'line';
  id: string;
  pieces: ConcisePiece[];
}

export type ChocolateBlock = ChocolateTrayBlock | ChocolateLineBlock;

export interface ConciseLayoutOption {
  value: ConciseLayout;
  label: string;
  description: string;
}

export const CONCISE_LAYOUT_OPTIONS: ConciseLayoutOption[] = [
  {
    value: 'off',
    label: 'Off',
    description: 'Full entries, with dates and detail',
  },
  {
    value: 'vertical',
    label: 'Vertical list',
    description: 'One short line per entry',
  },
  {
    value: 'horizontal',
    label: 'Horizontal list',
    description: 'Names on a single line',
  },
  {
    value: 'pills',
    label: 'Pill menu',
    description: 'Each name in a pill',
  },
  {
    value: 'chocolate',
    label: 'Chocolate-box menu',
    description: 'Grouped by organization, names side by side',
  },
];

const TRIGGER_LABEL: Record<ConciseLayout, string> = {
  off: 'Concise',
  vertical: 'Vertical',
  horizontal: 'Horizontal',
  pills: 'Pills',
  chocolate: 'Chocolate-box',
};

export function conciseLayoutTriggerLabel(layout: ConciseLayout): string {
  return TRIGGER_LABEL[layout];
}

export function defaultConciseLayout(sectionType: string): ConciseLayout {
  return CONCISE_ON_BY_DEFAULT.has(sectionType) ? 'chocolate' : 'off';
}

/** Null means "no explicit choice". Unknown strings also mean no explicit choice. */
export function parseConciseLayout(value: unknown): ConciseLayout | null {
  if (value == null) return null;
  const raw = (typeof value === 'string' ? value : '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  if (raw === 'OFF' || raw === 'NONE' || raw === 'FULL') return 'off';
  if (raw === 'VERTICAL' || raw === 'VERTICAL_LIST') return 'vertical';
  if (raw === 'HORIZONTAL' || raw === 'HORIZONTAL_LIST') return 'horizontal';
  if (raw === 'PILLS' || raw === 'PILL' || raw === 'PILL_MENU') return 'pills';
  if (raw === 'CHOCOLATE' || raw === 'CHOCOLATE_BOX' || raw === 'CHOCOLATE_BOX_MENU') {
    return 'chocolate';
  }
  return null;
}

export function resolveConciseLayout(value: unknown, sectionType: string): ConciseLayout {
  return parseConciseLayout(value) ?? defaultConciseLayout(sectionType);
}

export function serializeConciseLayout(layout: ConciseLayout): ConciseLayoutStored {
  if (layout === 'vertical') return 'VERTICAL';
  if (layout === 'horizontal') return 'HORIZONTAL';
  if (layout === 'pills') return 'PILLS';
  if (layout === 'chocolate') return 'CHOCOLATE';
  return 'OFF';
}

function clean(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

export function conciseHref(value: string | null | undefined): string | null {
  const trimmed = clean(value);
  if (!trimmed) return null;
  if (/^(?:https?:|mailto:|tel:)/i.test(trimmed)) return trimmed;
  return null;
}

export function toConcisePiece(sectionType: string, item: ConciseSource): ConcisePiece {
  switch (sectionType) {
    case 'EXPERIENCE':
      return {
        id: item.id,
        label: clean(item.role),
        note: clean(item.company) || null,
        href: item.companyUrl,
      };
    case 'EDUCATION': {
      const degree = [clean(item.degree), clean(item.fieldOfStudy)].filter(Boolean).join(' in ');
      const institution = clean(item.institution);
      return {
        id: item.id,
        label: degree || institution,
        note: degree ? institution || null : null,
        href: item.institutionUrl,
      };
    }
    case 'PROJECTS':
      return {
        id: item.id,
        label: clean(item.title),
        note: null,
        href: item.url || item.repoUrl,
      };
    case 'CERTIFICATIONS':
      return {
        id: item.id,
        label: clean(item.name),
        note: clean(item.issuer) || null,
        href: item.credentialUrl,
      };
    case 'AWARDS':
      return {
        id: item.id,
        label: clean(item.title),
        note: clean(item.issuer) || null,
        href: item.url,
      };
    case 'PUBLICATIONS':
      return {
        id: item.id,
        label: clean(item.title),
        note: clean(item.publisher) || null,
        href: item.url,
      };
    case 'VOLUNTEERING':
      return {
        id: item.id,
        label: clean(item.role),
        note: clean(item.organization) || null,
        href: item.url,
      };
    case 'CUSTOM':
      return {
        id: item.id,
        label: clean(item.title),
        note: clean(item.subtitle) || null,
        href: item.url,
      };
    default:
      return { id: item.id, label: clean(item.title || item.name || item.role), note: null };
  }
}

export function visibleConcisePieces(pieces: ConcisePiece[]): ConcisePiece[] {
  return pieces.filter((piece) => piece.label.trim().length > 0);
}

/**
 * Name is always shown. Organization is shown beside it only when all of
 * these are true: it is non-empty, it is not the same text as the name, and
 * this line is not already under an organization heading.
 */
export function conciseCaption(piece: ConcisePiece): ConciseCaption | null {
  const name = piece.label.trim();
  if (!name) return null;
  const org = clean(piece.note);
  if (!org || org.toLowerCase() === name.toLowerCase()) return { name, org: null };
  return { name, org };
}

/** Organization text for a full entry line. Hidden when grouped, blank, or a repeat of the name. */
export function organizationBesideName(
  name: string | null | undefined,
  org: string | null | undefined,
  grouped = false
): string | null {
  if (grouped) return null;
  return conciseCaption({ id: '', label: name ?? '', note: org })?.org ?? null;
}

/**
 * Chocolate-box structure.
 * An organization becomes a heading only when two or more entries share it.
 * Under that heading the pieces are names only. Every other entry keeps its
 * organization beside the name, in a row with the other ungrouped entries.
 */
export function chocolateBlocks(pieces: ConcisePiece[]): ChocolateBlock[] {
  const visible = visibleConcisePieces(pieces);
  const counts = new Map<string, number>();
  for (const piece of visible) {
    const org = conciseCaption(piece)?.org;
    if (!org) continue;
    const key = org.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const blocks: ChocolateBlock[] = [];
  const emitted = new Set<string>();
  let line: ConcisePiece[] | null = null;

  const flushLine = () => {
    if (!line || line.length === 0) {
      line = null;
      return;
    }
    blocks.push({ kind: 'line', id: line[0].id, pieces: line });
    line = null;
  };

  for (const piece of visible) {
    const org = conciseCaption(piece)?.org;
    const key = org?.toLowerCase() ?? '';
    const shared = Boolean(org) && (counts.get(key) ?? 0) >= 2;
    if (shared && org) {
      if (emitted.has(key)) continue;
      flushLine();
      emitted.add(key);
      const members = visible.filter((item) => conciseCaption(item)?.org?.toLowerCase() === key);
      blocks.push({ kind: 'tray', id: piece.id, org, pieces: members });
      continue;
    }
    if (!line) line = [];
    line.push(piece);
  }
  flushLine();
  return blocks;
}

const PIECE_SEPARATOR = ' · ';

/** Two em spaces: a tab-sized gap that justification can still widen. */
export const CHOCOLATE_PIECE_GAP = '\u2003\u2003';

/** A tray with this many names fills the row and justifies to the right edge. */
export const CHOCOLATE_JUSTIFY_AT = 3;

export function chocolateTraySpreads(count: number): boolean {
  return count >= CHOCOLATE_JUSTIFY_AT;
}

function pieceNameHtml(piece: ConcisePiece, name: string): string {
  const label = escapeHtml(name);
  const href = conciseHref(piece.href);
  if (!href) return label;
  return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
}

function pieceCaptionHtml(piece: ConcisePiece, includeOrg: boolean): string {
  const caption = conciseCaption(piece);
  if (!caption) return '';
  const name = pieceNameHtml(piece, caption.name);
  if (!includeOrg || !caption.org) return name;
  return `${name}<span class="resume-concise-note"> — ${escapeHtml(caption.org)}</span>`;
}

function joinedLabelsHtml(pieces: ConcisePiece[]): string {
  return visibleConcisePieces(pieces)
    .map((piece) => pieceCaptionHtml(piece, true))
    .filter(Boolean)
    .join(PIECE_SEPARATOR);
}

function chocolatePiecesHtml(pieces: ConcisePiece[], includeOrg: boolean): string {
  const body = pieces
    .map((piece) => {
      const inner = pieceCaptionHtml(piece, includeOrg);
      return inner ? `<span class="resume-concise-piece">${inner}</span>` : '';
    })
    .filter(Boolean)
    .join(CHOCOLATE_PIECE_GAP);
  const spread = chocolateTraySpreads(pieces.length) ? ' resume-concise-tray-justified' : '';
  return `<p class="resume-concise-tray-pieces${spread}">${body}</p>`;
}

export function conciseMenuHtml(
  pieces: ConcisePiece[],
  layout: Exclude<ConciseLayout, 'off'>
): string {
  const visible = visibleConcisePieces(pieces);
  if (visible.length === 0) return '';

  if (layout === 'vertical') {
    const lines = visible
      .map((piece) => {
        const inner = pieceCaptionHtml(piece, true);
        return inner ? `<p class="resume-concise-line">${inner}</p>` : '';
      })
      .join('');
    return `<div class="resume-concise resume-concise-vertical">${lines}</div>`;
  }

  if (layout === 'pills') {
    const pills = visible
      .map((piece) => {
        const inner = pieceCaptionHtml(piece, true);
        return inner ? `<span class="resume-concise-pill">${inner}</span>` : '';
      })
      .join('');
    return `<div class="resume-concise resume-concise-pills">${pills}</div>`;
  }

  if (layout === 'chocolate') {
    const blocks = chocolateBlocks(visible)
      .map((block) => {
        if (block.kind === 'tray') {
          return `<div class="resume-concise-tray"><p class="resume-concise-tray-name">${escapeHtml(block.org)}</p>${chocolatePiecesHtml(block.pieces, false)}</div>`;
        }
        return chocolatePiecesHtml(block.pieces, true);
      })
      .join('');
    return `<div class="resume-concise resume-concise-trays">${blocks}</div>`;
  }

  return `<p class="resume-concise resume-concise-horizontal">${joinedLabelsHtml(visible)}</p>`;
}
