'use client';

import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { restrictToParentElement, restrictToVerticalAxis } from '@dnd-kit/modifiers';
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowLeft, ChevronDown, Eye, EyeOff, GripVertical, Plus, Trash2 } from 'lucide-react';
import { useCallback, useMemo, useRef, useState } from 'react';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { ConciseLayoutControl } from '@/components/section-concise-layout/concise-layout-control';
import { ContentOrgGroupFrom } from '@/components/section-entry-grouping/content-org-group';
import { EntryGroupingControl } from '@/components/section-entry-grouping/entry-grouping-control';
import { SortableSubheadingRow } from '@/components/section-subheadings/section-subheadings-editor';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { notifyProfileUpdated } from '@/lib/events';
import { useReorderPersist } from '@/lib/hooks/use-reorder-persist';
import { useSectionReorderPersist } from '@/lib/hooks/use-section-reorder-persist';
import { CONCISE_LAYOUT_SECTION_TYPES } from '@/lib/section-concise-layout';
import {
  chunkMixedIdsByOrg,
  ENTRY_GROUPING_SECTION_TYPES,
  parseEntryGrouping,
} from '@/lib/section-entry-grouping';
import {
  addSubHeadingGroup,
  createDefaultSubHeadings,
  customContentItemIds,
  flattenSubheadingSortableIds,
  fromSubheadingSortableId,
  isSubheadingSortableId,
  isSubHeadingsEnabled,
  MAX_SUBHEADING_GROUPS,
  moveFlattenedSortableIds,
  parseSubHeadings,
  pruneMissingSubHeadingEntries,
  rebuildSubHeadingsFromSortableIds,
  removeSubHeadingGroup,
  reorderItemsByIds,
  setGroupLabel,
  SUBHEADING_SECTION_TYPES,
} from '@/lib/section-subheadings';
import { type EntryEditGuard, type RegisterEntryEditGuard } from '../lib/entry-edit-guard';
import {
  hasContactDraftChanges,
  hasProfileChanges,
  type ContactDraft,
} from '@/lib/stores/builder-store';
import { cn } from '@/lib/utils';

import { saveProfileDraft } from '../lib/save-profile-draft';
import { AddSectionDialog } from './add-section-dialog';
import { useBuilderStore } from './builder-store-provider';
import { usePersistSectionConciseLayout } from './connected-section-concise-layout';
import { usePersistSectionEntryGrouping } from './connected-section-entry-grouping';
import { usePersistSectionSubHeadings } from './connected-section-subheadings';
import { FormSaveBar } from './form-save-bar';

import { AwardsSection } from '../[section]/awards-section';
import { CertificationsSection } from '../[section]/certifications-section';
import { CustomSection } from '../[section]/custom-section';
import { InterestsSection } from '../[section]/interests-section';
import { LanguagesSection } from '../[section]/languages-section';
import { PublicationsSection } from '../[section]/publications-section';
import { ReferencesSection } from '../[section]/references-section';
import { VolunteeringSection } from '../[section]/volunteering-section';
import { BasicInfoForm } from '../sections/basic-info-form';
import { ContactDetailsSection } from '../sections/contact-details-section';
import { EducationSection } from '../sections/education-section';
import { ExperienceSection } from '../sections/experience-section';
import { PhotosSection } from '../sections/photos-section';
import { ProjectsSection } from '../sections/projects-section';
import { SkillsSection } from '../sections/skills-section';
import { SummarySection } from '../sections/summary-section';
import { TotalExperienceField } from '../sections/total-experience-field';

import type {
  Award as AwardType,
  Certification,
  Education,
  FullProfile,
  ProfileSection,
  Project,
  SectionType,
  WorkExperience,
} from '@/types';

// ──────────────────────────────────────────────
// Section type → editor mapping
// ──────────────────────────────────────────────

/** Section types we skip in the all-sections view (handled elsewhere or non-editable here).
 *  PHOTOS is merged into BASIC_INFO (Header), so it is skipped as a standalone row. */
const SKIPPED_SECTIONS = new Set(['SHARE', 'SETTINGS', 'GITHUB', 'LINKS', 'CONTACT', 'PHOTOS']);

/** Display titles for each section type */
const SECTION_TITLES: Record<string, string> = {
  BASIC_INFO: 'Header',
  PHOTOS: 'Photos',
  SUMMARY: 'Summary',
  EXPERIENCE: 'Work Experience',
  EDUCATION: 'Education',
  SKILLS: 'Skills',
  PROJECTS: 'Projects',
  LINKS: 'Links',
  AWARDS: 'Awards',
  CERTIFICATIONS: 'Certifications',
  PUBLICATIONS: 'Publications',
  VOLUNTEERING: 'Volunteering',
  LANGUAGES: 'Languages',
  INTERESTS: 'Interests',
  REFERENCES: 'References',
  CUSTOM: 'Custom Section',
};

/** Sections that render as entry cards when expanded (click entry → focused edit panel) */
const ENTRY_SECTIONS = new Set<string>([
  'EXPERIENCE',
  'EDUCATION',
  'PROJECTS',
  'AWARDS',
  'CERTIFICATIONS',
]);
const FORM_SECTION_TYPES = new Set(['BASIC_INFO', 'SUMMARY']);

/** Section types that are pinned at the top and NOT draggable */
const PINNED_SECTION_TYPES = new Set<string>(['BASIC_INFO']);

/** Stable DndContext id — must not use useId() (hydration mismatch in nested SSR trees). */
const SECTION_DND_CONTEXT_ID = 'builder-all-sections-dnd';

/** Singular display name for "Add ___" buttons */
const ENTRY_SINGULAR: Record<string, string> = {
  EXPERIENCE: 'Experience',
  EDUCATION: 'Education',
  PROJECTS: 'Project',
  AWARDS: 'Award',
  CERTIFICATIONS: 'Certification',
};

type EditingEntry = {
  sectionType: string;
  sectionId: string;
  entryId: string | 'new';
};

type EntryInfo = {
  id: string;
  title: string;
  subtitle?: string;
  meta?: string;
  isVisible?: boolean;
};

/** API path prefix for each entry type (used for visibility toggle PATCH). */
const ENTRY_API_PATH: Record<string, string> = {
  EXPERIENCE: '/api/profile/experiences',
  EDUCATION: '/api/profile/education',
  PROJECTS: '/api/profile/projects',
  AWARDS: '/api/profile/awards',
  CERTIFICATIONS: '/api/profile/certifications',
};

/** Store key holding the entry array for each section type. */
const ENTRY_STORE_KEY: Record<string, keyof FullProfile> = {
  EXPERIENCE: 'workExperiences',
  EDUCATION: 'educations',
  PROJECTS: 'projects',
  AWARDS: 'awards',
  CERTIFICATIONS: 'certifications',
};

function formatDateRange(
  start?: Date | string | null,
  end?: Date | string | null,
  isCurrent?: boolean
): string {
  const fmt = (d: Date | string) => {
    const date = typeof d === 'string' ? new Date(d) : d;
    // Month-precision dates are stored as UTC; format in UTC to keep the month stable.
    return date.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
  };
  if (!start) return '';
  const startStr = fmt(start);
  if (isCurrent) return `${startStr} – Present`;
  if (end) return `${startStr} – ${fmt(end)}`;
  return startStr;
}

/** Entry count badge for list-based sections (null when not applicable). */
function getSectionEntryCount(sectionType: string, profile: FullProfile): number | null {
  switch (sectionType) {
    case 'EXPERIENCE':
      return profile.workExperiences.length;
    case 'EDUCATION':
      return profile.educations.length;
    case 'PROJECTS':
      return profile.projects.length;
    case 'AWARDS':
      return profile.awards.length;
    case 'CERTIFICATIONS':
      return profile.certifications.length;
    default:
      return null;
  }
}

// ──────────────────────────────────────────────
// Sortable Section Card (wraps each section accordion card)
// ──────────────────────────────────────────────

function SectionGrip({
  disabled,
  isDragging,
  attributes,
  listeners,
}: {
  disabled?: boolean;
  isDragging?: boolean;
  attributes?: React.HTMLAttributes<HTMLButtonElement>;
  listeners?: React.HTMLAttributes<HTMLButtonElement>;
}) {
  if (disabled) {
    return <span className="flex h-8 w-6 shrink-0" aria-hidden />;
  }

  return (
    <button
      {...attributes}
      {...listeners}
      className={cn('builder-grip', isDragging && 'cursor-grabbing text-muted-foreground')}
      title="Drag to reorder section"
      type="button"
    >
      <GripVertical className="h-4 w-4" />
    </button>
  );
}

function SortableSectionCard({
  id,
  disabled,
  children,
}: {
  id: string;
  disabled?: boolean;
  children: (dragHandle: React.ReactNode) => React.ReactNode;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled,
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  return (
    <div ref={setNodeRef} style={style} className={cn(isDragging && 'z-50 opacity-90')}>
      {children(
        <SectionGrip
          disabled={disabled}
          isDragging={isDragging}
          attributes={attributes}
          listeners={listeners}
        />
      )}
    </div>
  );
}

// ──────────────────────────────────────────────
// Sortable Entry Card (wraps each entry in list-based sections)
// ──────────────────────────────────────────────

function SortableEntryCard({
  id,
  disabled,
  children,
}: {
  id: string;
  disabled?: boolean;
  children: (dragHandle: React.ReactNode) => React.ReactNode;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled,
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  const dragHandle = disabled ? (
    <span className="flex h-8 w-6 shrink-0" aria-hidden />
  ) : (
    <button
      {...attributes}
      {...listeners}
      className={cn('builder-grip', isDragging && 'cursor-grabbing text-muted-foreground')}
      title="Drag to reorder"
      type="button"
    >
      <GripVertical className="h-4 w-4" />
    </button>
  );

  return (
    <div ref={setNodeRef} style={style} className={cn(isDragging && 'z-50 opacity-90')}>
      {children(dragHandle)}
    </div>
  );
}

// ──────────────────────────────────────────────
// Component
// ──────────────────────────────────────────────

type PendingEntryDelete = {
  sectionType: string;
  entryId: string;
  title: string;
};

export function AllSectionsEditor() {
  // ── Local state ──
  const [expandedSection, setExpandedSection] = useState<string | null>(null);
  const [editingEntry, setEditingEntry] = useState<EditingEntry | null>(null);
  const [showDiscardWarning, setShowDiscardWarning] = useState(false);
  const [pendingEntryDelete, setPendingEntryDelete] = useState<PendingEntryDelete | null>(null);
  const [isDeletingEntry, setIsDeletingEntry] = useState(false);

  // ── Store state ──
  const draftProfile = useBuilderStore((s) => s.draftProfile);
  const savedProfile = useBuilderStore((s) => s.savedProfile);
  const contactDraft = useBuilderStore((s) => s.contactDraft);
  const savedContact = useBuilderStore((s) => s.savedContact);
  const isSaving = useBuilderStore((s) => s.isSaving);
  const updateDraft = useBuilderStore((s) => s.updateDraft);
  const updateContactDraft = useBuilderStore((s) => s.updateContactDraft);
  const commitInlineChange = useBuilderStore((s) => s.commitInlineChange);
  const markSaved = useBuilderStore((s) => s.markSaved);
  const discardChanges = useBuilderStore((s) => s.discardChanges);
  const setSaving = useBuilderStore((s) => s.setSaving);
  const isApplyingProposal = useBuilderStore((s) => s.isApplyingProposal);
  const setInlineEditing = useBuilderStore((s) => s.setInlineEditing);

  // ── Derived state ──
  const profileChanged = hasProfileChanges(draftProfile, savedProfile);
  const contactChanged = hasContactDraftChanges(contactDraft, savedContact);
  const hasFormChanges = profileChanged || contactChanged;

  // ── DnD: Section reorder ──
  const sectionSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const handleSectionReorderCommit = useCallback(
    (reorderedSections: ProfileSection[]) => {
      // Update sortOrder values to match new positions
      const updated = reorderedSections.map((s, i) => ({ ...s, sortOrder: i }));
      commitInlineChange({ sections: updated });
    },
    [commitInlineChange]
  );

  const persistSectionOrder = useSectionReorderPersist(handleSectionReorderCommit);

  // ── DnD: Entry reorder hooks ──
  const persistExperienceOrder = useReorderPersist<WorkExperience>('workExperience', (items) => {
    commitInlineChange({ workExperiences: items });
  });
  const persistEducationOrder = useReorderPersist<Education>('education', (items) => {
    commitInlineChange({ educations: items });
  });
  const persistProjectOrder = useReorderPersist<Project>('project', (items) => {
    commitInlineChange({ projects: items });
  });
  const persistAwardOrder = useReorderPersist<AwardType>('award', (items) => {
    commitInlineChange({ awards: items });
  });
  const persistCertificationOrder = useReorderPersist<Certification>('certification', (items) => {
    commitInlineChange({ certifications: items });
  });
  const persistSubHeadings = usePersistSectionSubHeadings();
  const persistEntryGrouping = usePersistSectionEntryGrouping();
  const persistConciseLayout = usePersistSectionConciseLayout();

  type AnyReorderFn = (items: Array<{ id: string }>) => Promise<void>;

  const entryReorderMap = useMemo<Record<string, AnyReorderFn>>(
    () => ({
      EXPERIENCE: persistExperienceOrder as unknown as AnyReorderFn,
      EDUCATION: persistEducationOrder as unknown as AnyReorderFn,
      PROJECTS: persistProjectOrder as unknown as AnyReorderFn,
      AWARDS: persistAwardOrder as unknown as AnyReorderFn,
      CERTIFICATIONS: persistCertificationOrder as unknown as AnyReorderFn,
    }),
    [
      persistExperienceOrder,
      persistEducationOrder,
      persistProjectOrder,
      persistAwardOrder,
      persistCertificationOrder,
    ]
  );

  // ── Handlers ──
  const handleProfileUpdate = useCallback(
    (updates: Partial<FullProfile>) => {
      updateDraft(updates);
    },
    [updateDraft]
  );

  const handleContactUpdate = useCallback(
    (updates: Partial<ContactDraft>) => {
      updateContactDraft(updates);

      // Sync contact fields back to draftProfile.contactInfo so that:
      // 1. The resume preview reflects the change immediately
      // 2. If ContactDetailsSection remounts (accordion collapse/expand),
      //    it rebuilds entries from the up-to-date contactInfo
      const ci = (draftProfile.contactInfo ?? {}) as Record<string, unknown>;
      const merged = { ...ci };
      let changed = false;
      for (const key of Object.keys(updates) as (keyof ContactDraft)[]) {
        if (updates[key] !== undefined && merged[key] !== updates[key]) {
          merged[key] = updates[key];
          changed = true;
        }
      }
      if (changed) {
        updateDraft({ contactInfo: merged as FullProfile['contactInfo'] });
      }
    },
    [updateContactDraft, updateDraft, draftProfile.contactInfo]
  );

  const handleInlineUpdate = useCallback(
    (updates: Partial<FullProfile>) => {
      commitInlineChange(updates);
    },
    [commitInlineChange]
  );

  const handleInlineEditingChange = useCallback(
    (isEditing: boolean) => {
      setInlineEditing(isEditing);
    },
    [setInlineEditing]
  );

  const handleTotalExperiencePreview = useCallback(
    (totalExperience: string | null) => {
      updateDraft({ totalExperience });
    },
    [updateDraft]
  );

  const handleTotalExperiencePersisted = useCallback(
    (totalExperience: string | null) => {
      commitInlineChange({ totalExperience });
    },
    [commitInlineChange]
  );

  const handleTotalExperienceVisibleChange = useCallback(
    (totalExperienceVisible: boolean) => {
      commitInlineChange({ totalExperienceVisible });
    },
    [commitInlineChange]
  );

  const handleTotalExperienceUnitsChange = useCallback(
    (units: { showYears: boolean; showMonths: boolean }) => {
      commitInlineChange({
        totalExperienceShowYears: units.showYears,
        totalExperienceShowMonths: units.showMonths,
      });
    },
    [commitInlineChange]
  );

  const handleSave = useCallback(async (): Promise<boolean> => {
    // An AI suggestion is mid-flight against this resume's text on the
    // server. The draft here may be a moment behind it, so saving now could
    // write the older text back over the applied one. Refusing for the
    // handful of milliseconds the apply takes is the narrowest fix that
    // actually closes the window.
    if (isApplyingProposal) return false;

    setSaving(true);
    try {
      await saveProfileDraft({
        draftProfile,
        contactDraft,
        shouldSaveProfile: profileChanged,
        shouldSaveContact: contactChanged,
      });

      markSaved();
      notifyProfileUpdated();
      return true;
    } catch (error) {
      console.error('Save error:', error);
      return false;
    } finally {
      setSaving(false);
    }
  }, [
    profileChanged,
    contactChanged,
    draftProfile,
    contactDraft,
    markSaved,
    setSaving,
    isApplyingProposal,
  ]);

  const handleDiscard = useCallback(() => {
    discardChanges();
  }, [discardChanges]);

  const handleFormSectionSave = useCallback(async () => {
    const didSave = await handleSave();
    if (didSave) {
      setExpandedSection(null);
    }
  }, [handleSave]);

  const handleFormSectionDiscard = useCallback(() => {
    if (hasFormChanges) {
      setShowDiscardWarning(true);
      return;
    }
    setExpandedSection(null);
  }, [hasFormChanges]);

  const handleConfirmDiscard = useCallback(() => {
    handleDiscard();
    setShowDiscardWarning(false);
    setExpandedSection(null);
  }, [handleDiscard]);

  const handleCancelDiscard = useCallback(() => {
    setShowDiscardWarning(false);
  }, []);

  // ── Entry card helpers ──

  /** Extract entry summaries for list-based sections */
  const getEntries = useCallback(
    (sectionType: string): EntryInfo[] => {
      switch (sectionType) {
        case 'EXPERIENCE':
          return draftProfile.workExperiences.map((exp) => ({
            id: exp.id,
            title: exp.role || 'Untitled Role',
            subtitle: exp.company || undefined,
            meta: formatDateRange(exp.startDate, exp.endDate, exp.isCurrent),
            isVisible: exp.isVisible,
          }));
        case 'EDUCATION':
          return draftProfile.educations.map((edu) => ({
            id: edu.id,
            title: [edu.degree, edu.fieldOfStudy].filter(Boolean).join(' in ') || 'Education',
            subtitle: edu.institution || undefined,
            meta: formatDateRange(edu.startDate, edu.endDate, edu.isCurrent),
            isVisible: edu.isVisible,
          }));
        case 'PROJECTS':
          return draftProfile.projects.map((proj) => ({
            id: proj.id,
            title: proj.title || 'Untitled Project',
            subtitle: proj.shortDesc || undefined,
            isVisible: proj.isVisible,
          }));
        case 'AWARDS':
          return draftProfile.awards.map((award) => ({
            id: award.id,
            title: award.title || 'Untitled Award',
            subtitle: award.issuer || undefined,
            meta: award.date ? formatDateRange(award.date) : undefined,
            isVisible: award.isVisible,
          }));
        case 'CERTIFICATIONS':
          return draftProfile.certifications.map((cert) => ({
            id: cert.id,
            title: cert.name || 'Untitled Certification',
            subtitle: cert.issuer || undefined,
            meta: cert.issueDate ? formatDateRange(cert.issueDate) : undefined,
            isVisible: cert.isVisible,
          }));
        default:
          return [];
      }
    },
    [draftProfile]
  );

  const getStoreItems = useCallback(
    (sectionType: string): Array<{ id: string }> => {
      switch (sectionType) {
        case 'EXPERIENCE':
          return draftProfile.workExperiences;
        case 'EDUCATION':
          return draftProfile.educations;
        case 'PROJECTS':
          return draftProfile.projects;
        case 'AWARDS':
          return draftProfile.awards;
        case 'CERTIFICATIONS':
          return draftProfile.certifications;
        default:
          return [];
      }
    },
    [draftProfile]
  );

  const entryIdsForSubheadings = useCallback(
    (section: ProfileSection): string[] => {
      if (ENTRY_SECTIONS.has(section.type)) {
        return getEntries(section.type).map((entry) => entry.id);
      }
      return customContentItemIds(section.customContent);
    },
    [getEntries]
  );

  const handleSubHeadingsToggle = useCallback(
    (section: ProfileSection, enabled: boolean) => {
      persistSubHeadings(
        section.id,
        enabled ? createDefaultSubHeadings(entryIdsForSubheadings(section)) : null
      );
    },
    [entryIdsForSubheadings, persistSubHeadings]
  );

  const handleAddSubHeading = useCallback(
    (section: ProfileSection) => {
      persistSubHeadings(section.id, addSubHeadingGroup(parseSubHeadings(section.subHeadings)));
    },
    [persistSubHeadings]
  );

  const handleDeleteSubHeading = useCallback(
    (section: ProfileSection, groupId: string) => {
      persistSubHeadings(
        section.id,
        removeSubHeadingGroup(parseSubHeadings(section.subHeadings), groupId)
      );
    },
    [persistSubHeadings]
  );

  const handleRenameSubHeading = useCallback(
    (section: ProfileSection, groupId: string, label: string) => {
      persistSubHeadings(
        section.id,
        setGroupLabel(parseSubHeadings(section.subHeadings), groupId, label)
      );
    },
    [persistSubHeadings]
  );

  const handleEditComplete = useCallback(() => {
    setEditingEntry(null);
  }, []);

  /** Focused entry editor registers dirty-state here so Back can gate navigation. */
  const entryEditGuardRef = useRef<EntryEditGuard | null>(null);

  const registerEntryEditGuard = useCallback<RegisterEntryEditGuard>((guard) => {
    entryEditGuardRef.current = guard;
  }, []);

  const handleBackFromEntry = useCallback(() => {
    const guard = entryEditGuardRef.current;
    if (guard?.hasUnsavedChanges()) {
      guard.requestAttention();
      return;
    }
    handleEditComplete();
  }, [handleEditComplete]);

  // ── Entry visibility toggle ──
  const entryVisibilityAbortRef = useRef<AbortController | null>(null);

  const toggleEntryVisibility = useCallback(
    async (e: React.MouseEvent, sectionType: string, entryId: string) => {
      e.stopPropagation(); // Don't open the entry editor

      const storeKey = ENTRY_STORE_KEY[sectionType];
      const apiPath = ENTRY_API_PATH[sectionType];
      if (!storeKey || !apiPath) return;

      const items = (draftProfile[storeKey] as Array<{ id: string; isVisible?: boolean }>) || [];
      const entry = items.find((item) => item.id === entryId);
      if (!entry) return;

      const newVisible = !(entry.isVisible ?? true);
      const updatedItems = items.map((item) =>
        item.id === entryId ? { ...item, isVisible: newVisible } : item
      );

      // Optimistic update
      commitInlineChange({ [storeKey]: updatedItems });

      // Persist
      entryVisibilityAbortRef.current?.abort();
      const controller = new AbortController();
      entryVisibilityAbortRef.current = controller;

      try {
        const response = await fetch(`${apiPath}/${entryId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isVisible: newVisible }),
          signal: controller.signal,
        });

        if (!response.ok) {
          console.error('Failed to persist entry visibility:', await response.text());
          commitInlineChange({ [storeKey]: items }); // revert
        } else {
          notifyProfileUpdated();
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        console.error('Failed to persist entry visibility:', err);
        commitInlineChange({ [storeKey]: items }); // revert
      }
    },
    [draftProfile, commitInlineChange]
  );

  const requestEntryDelete = useCallback(
    (e: React.MouseEvent, sectionType: string, entry: EntryInfo) => {
      e.stopPropagation();
      setPendingEntryDelete({
        sectionType,
        entryId: entry.id,
        title: entry.title,
      });
    },
    []
  );

  const handleConfirmEntryDelete = useCallback(async () => {
    if (!pendingEntryDelete) return;

    const { sectionType, entryId } = pendingEntryDelete;
    const storeKey = ENTRY_STORE_KEY[sectionType];
    const apiPath = ENTRY_API_PATH[sectionType];
    if (!storeKey || !apiPath) {
      setPendingEntryDelete(null);
      return;
    }

    const items = (draftProfile[storeKey] as Array<{ id: string }>) || [];
    const previousItems = items;
    const updatedItems = items.filter((item) => item.id !== entryId);

    setIsDeletingEntry(true);
    commitInlineChange({ [storeKey]: updatedItems });

    try {
      const response = await fetch(`${apiPath}/${entryId}`, { method: 'DELETE' });
      if (!response.ok) {
        console.error('Failed to delete entry:', await response.text());
        commitInlineChange({ [storeKey]: previousItems });
        return;
      }

      if (editingEntry?.sectionType === sectionType && editingEntry.entryId === entryId) {
        setEditingEntry(null);
      }
      const section = (draftProfile.sections || []).find((item) => item.type === sectionType);
      if (section && isSubHeadingsEnabled(section.subHeadings)) {
        persistSubHeadings(
          section.id,
          pruneMissingSubHeadingEntries(
            parseSubHeadings(section.subHeadings),
            updatedItems.map((item) => item.id)
          )
        );
      }
      notifyProfileUpdated();
      setPendingEntryDelete(null);
    } catch (err) {
      console.error('Failed to delete entry:', err);
      commitInlineChange({ [storeKey]: previousItems });
    } finally {
      setIsDeletingEntry(false);
    }
  }, [pendingEntryDelete, draftProfile, commitInlineChange, editingEntry, persistSubHeadings]);

  // ── Entry drag-end handler (generic for any entry section) ──
  const handleEntryDragEnd = useCallback(
    (section: ProfileSection, event: DragEndEvent) => {
      const { active, over } = event;
      if (!over || active.id === over.id) return;

      const persistFn = entryReorderMap[section.type];
      if (!persistFn) return;

      const storeItems = getStoreItems(section.type);
      const parsed = parseSubHeadings(section.subHeadings);

      if (!parsed) {
        const oldIndex = storeItems.findIndex((item) => item.id === active.id);
        const newIndex = storeItems.findIndex((item) => item.id === over.id);
        if (oldIndex === -1 || newIndex === -1) return;
        persistFn(arrayMove([...storeItems], oldIndex, newIndex));
        return;
      }

      const flattened = flattenSubheadingSortableIds(storeItems, parsed);
      const nextFlat = moveFlattenedSortableIds(flattened, String(active.id), String(over.id));
      if (nextFlat.join('\0') === flattened.join('\0')) return;

      const rebuilt = rebuildSubHeadingsFromSortableIds(nextFlat, parsed);
      const nextItems = reorderItemsByIds(storeItems, rebuilt.entryIds);
      const orderChanged = nextItems.some((item, index) => item.id !== storeItems[index]?.id);
      if (orderChanged) persistFn(nextItems);
      persistSubHeadings(section.id, { groups: rebuilt.groups });
    },
    [entryReorderMap, getStoreItems, persistSubHeadings]
  );

  /** Render entry cards + "Add" button when a list-based section is expanded */
  const renderEntryList = useCallback(
    (section: ProfileSection) => {
      const entries = getEntries(section.type);
      const singularName = ENTRY_SINGULAR[section.type] || section.title || 'Item';
      const parsedSubHeadings = parseSubHeadings(section.subHeadings);
      const sortableIds = parsedSubHeadings
        ? flattenSubheadingSortableIds(entries, parsedSubHeadings)
        : entries.map((entry) => entry.id);
      const entryById = new Map(entries.map((entry) => [entry.id, entry]));
      const dndId = `entry-dnd-${section.id}`;

      const experienceMeta =
        section.type === 'EXPERIENCE' ? (
          <div className="mb-6">
            <TotalExperienceField
              override={draftProfile.totalExperience}
              visible={draftProfile.totalExperienceVisible}
              showYears={draftProfile.totalExperienceShowYears}
              showMonths={draftProfile.totalExperienceShowMonths}
              experiences={draftProfile.workExperiences}
              onPreviewChange={handleTotalExperiencePreview}
              onPersisted={handleTotalExperiencePersisted}
              onVisibleChange={handleTotalExperienceVisibleChange}
              onUnitsChange={handleTotalExperienceUnitsChange}
            />
          </div>
        ) : null;

      const groupingMode = parseEntryGrouping(section.entryGrouping);
      const groupingOn = groupingMode !== 'off' && ENTRY_GROUPING_SECTION_TYPES.has(section.type);

      const renderEntryCard = (entry: EntryInfo, hideSubtitle = false) => {
        const entryHidden = entry.isVisible === false;
        const secondary = [!hideSubtitle ? entry.subtitle : null, entry.meta]
          .filter(Boolean)
          .join(' · ');
        return (
          <SortableEntryCard key={entry.id} id={entry.id}>
            {(dragHandle) => (
              <div
                className={cn(
                  'group/entry flex w-full items-center gap-1.5 rounded-xl py-2.5 pl-0.5 pr-1 text-left transition-colors hover:bg-foreground/[0.04]',
                  entryHidden && 'opacity-50'
                )}
              >
                {dragHandle}
                <button
                  type="button"
                  onClick={() =>
                    setEditingEntry({
                      sectionType: section.type,
                      sectionId: section.id,
                      entryId: entry.id,
                    })
                  }
                  className="min-w-0 flex-1 py-0.5 text-left"
                >
                  <p className="truncate text-sm font-medium tracking-[-0.01em]">{entry.title}</p>
                  {secondary ? (
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">{secondary}</p>
                  ) : null}
                </button>
                <span
                  role="button"
                  tabIndex={0}
                  onClick={(e) => toggleEntryVisibility(e, section.type, entry.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      toggleEntryVisibility(
                        e as unknown as React.MouseEvent,
                        section.type,
                        entry.id
                      );
                    }
                  }}
                  className="builder-quiet-btn"
                  title={entryHidden ? 'Show on resume' : 'Hide from resume'}
                >
                  {entryHidden ? (
                    <EyeOff className="h-3.5 w-3.5" />
                  ) : (
                    <Eye className="h-3.5 w-3.5" />
                  )}
                </span>
                <button
                  type="button"
                  onClick={(e) => requestEntryDelete(e, section.type, entry)}
                  className="builder-quiet-btn hover:text-destructive"
                  title={`Delete ${singularName.toLowerCase()}`}
                  aria-label={`Delete ${entry.title}`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </SortableEntryCard>
        );
      };

      const addButtons = (
        <div className={cn('flex flex-wrap items-center gap-1', entries.length === 0 && 'pt-1')}>
          <button
            type="button"
            onClick={() =>
              setEditingEntry({
                sectionType: section.type,
                sectionId: section.id,
                entryId: 'new',
              })
            }
            className="builder-add-btn"
          >
            <Plus className="h-3.5 w-3.5" />
            Add {singularName}
          </button>
          {parsedSubHeadings && parsedSubHeadings.groups.length < MAX_SUBHEADING_GROUPS ? (
            <button
              type="button"
              onClick={() => handleAddSubHeading(section)}
              className="builder-add-btn"
            >
              <Plus className="h-3.5 w-3.5" />
              Add sub-heading
            </button>
          ) : null}
        </div>
      );

      const list =
        sortableIds.length === 0 ? null : (
          <DndContext
            id={dndId}
            sensors={sectionSensors}
            collisionDetection={closestCenter}
            onDragEnd={(event) => handleEntryDragEnd(section, event)}
            modifiers={[restrictToVerticalAxis, restrictToParentElement]}
          >
            <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
              <div className="space-y-0.5">
                {groupingOn
                  ? chunkMixedIdsByOrg(
                      sortableIds,
                      entryById,
                      isSubheadingSortableId,
                      (entry) => entry.subtitle,
                      groupingMode
                    ).map((chunk) => {
                      if (chunk.type === 'heading') {
                        const groupId = fromSubheadingSortableId(chunk.id);
                        const group = parsedSubHeadings?.groups.find((item) => item.id === groupId);
                        if (!group) return null;
                        return (
                          <SortableSubheadingRow
                            key={chunk.id}
                            groupId={group.id}
                            label={group.label}
                            onLabelCommit={(label) =>
                              handleRenameSubHeading(section, group.id, label)
                            }
                            onDelete={() => handleDeleteSubHeading(section, group.id)}
                          />
                        );
                      }
                      return (
                        <ContentOrgGroupFrom key={chunk.group.id} group={chunk.group}>
                          {chunk.group.entries.map((entry) =>
                            renderEntryCard(entry, chunk.group.grouped)
                          )}
                        </ContentOrgGroupFrom>
                      );
                    })
                  : parsedSubHeadings
                    ? sortableIds.map((id) => {
                        if (isSubheadingSortableId(id)) {
                          const groupId = fromSubheadingSortableId(id);
                          const group = parsedSubHeadings.groups.find(
                            (item) => item.id === groupId
                          );
                          if (!group) return null;
                          return (
                            <SortableSubheadingRow
                              key={id}
                              groupId={group.id}
                              label={group.label}
                              onLabelCommit={(label) =>
                                handleRenameSubHeading(section, group.id, label)
                              }
                              onDelete={() => handleDeleteSubHeading(section, group.id)}
                            />
                          );
                        }
                        const entry = entryById.get(id);
                        return entry ? renderEntryCard(entry) : null;
                      })
                    : entries.map((entry) => renderEntryCard(entry))}
              </div>
            </SortableContext>
          </DndContext>
        );

      return (
        <div>
          {experienceMeta}
          <div className="space-y-1">
            {list}
            {addButtons}
          </div>
        </div>
      );
    },
    [
      getEntries,
      sectionSensors,
      handleEntryDragEnd,
      handleAddSubHeading,
      handleDeleteSubHeading,
      handleRenameSubHeading,
      toggleEntryVisibility,
      requestEntryDelete,
      draftProfile.totalExperience,
      draftProfile.totalExperienceVisible,
      draftProfile.totalExperienceShowYears,
      draftProfile.totalExperienceShowMonths,
      draftProfile.workExperiences,
      handleTotalExperiencePreview,
      handleTotalExperiencePersisted,
      handleTotalExperienceVisibleChange,
      handleTotalExperienceUnitsChange,
    ]
  );

  /** Render a section editor with autoEditId for focused entry editing */
  const renderSectionEditor = useCallback(
    (sectionType: string, entryId: string | 'new') => {
      switch (sectionType) {
        case 'EXPERIENCE':
          return (
            <ExperienceSection
              experiences={draftProfile.workExperiences}
              profileId={draftProfile.id}
              onUpdate={(workExperiences) => handleInlineUpdate({ workExperiences })}
              onEditingStateChange={handleInlineEditingChange}
              autoEditId={entryId}
              onEditComplete={handleEditComplete}
              onRegisterEditGuard={registerEntryEditGuard}
            />
          );
        case 'EDUCATION':
          return (
            <EducationSection
              educations={draftProfile.educations}
              profileId={draftProfile.id}
              onUpdate={(educations) => handleInlineUpdate({ educations })}
              autoEditId={entryId}
              onEditComplete={handleEditComplete}
              onRegisterEditGuard={registerEntryEditGuard}
            />
          );
        case 'PROJECTS':
          return (
            <ProjectsSection
              projects={draftProfile.projects}
              profileId={draftProfile.id}
              onUpdate={(projects) => handleInlineUpdate({ projects })}
              autoEditId={entryId}
              onEditComplete={handleEditComplete}
              onRegisterEditGuard={registerEntryEditGuard}
            />
          );
        case 'AWARDS':
          return (
            <AwardsSection
              awards={draftProfile.awards}
              profileId={draftProfile.id}
              onUpdate={(awards: AwardType[]) => handleInlineUpdate({ awards })}
              autoEditId={entryId}
              onEditComplete={handleEditComplete}
              onRegisterEditGuard={registerEntryEditGuard}
            />
          );
        case 'CERTIFICATIONS':
          return (
            <CertificationsSection
              certifications={draftProfile.certifications}
              profileId={draftProfile.id}
              onUpdate={(certifications: Certification[]) => handleInlineUpdate({ certifications })}
              autoEditId={entryId}
              onEditComplete={handleEditComplete}
              onRegisterEditGuard={registerEntryEditGuard}
            />
          );
        default:
          return null;
      }
    },
    [
      draftProfile,
      handleInlineUpdate,
      handleInlineEditingChange,
      handleEditComplete,
      registerEntryEditGuard,
    ]
  );

  // ── Render a single section editor by type (for non-entry sections) ──
  const renderSection = (section: ProfileSection) => {
    const { type } = section;

    if (SKIPPED_SECTIONS.has(type)) return null;

    switch (type) {
      case 'BASIC_INFO':
        return (
          <div className="space-y-8">
            <PhotosSection
              profile={draftProfile}
              onUpdateAction={handleProfileUpdate}
              onInlineUpdate={handleInlineUpdate}
              embedded
            />
            <BasicInfoForm profile={draftProfile} onUpdate={handleProfileUpdate} embedded />
            <ContactDetailsSection
              profile={draftProfile}
              onProfileUpdate={handleProfileUpdate}
              onContactUpdate={handleContactUpdate}
              onLinksUpdate={(links) => handleInlineUpdate({ links })}
            />
          </div>
        );

      case 'SUMMARY':
        return <SummarySection profile={draftProfile} onUpdate={handleProfileUpdate} embedded />;

      case 'EXPERIENCE':
        return (
          <ExperienceSection
            experiences={draftProfile.workExperiences}
            profileId={draftProfile.id}
            onUpdate={(workExperiences) => handleInlineUpdate({ workExperiences })}
            totalExperience={draftProfile.totalExperience}
            totalExperienceVisible={draftProfile.totalExperienceVisible}
            totalExperienceShowYears={draftProfile.totalExperienceShowYears}
            totalExperienceShowMonths={draftProfile.totalExperienceShowMonths}
            onTotalExperiencePreview={handleTotalExperiencePreview}
            onTotalExperiencePersisted={handleTotalExperiencePersisted}
            onTotalExperienceVisibleChange={handleTotalExperienceVisibleChange}
            onTotalExperienceUnitsChange={handleTotalExperienceUnitsChange}
            onEditingStateChange={handleInlineEditingChange}
            embedded
          />
        );

      case 'EDUCATION':
        return (
          <EducationSection
            educations={draftProfile.educations}
            profileId={draftProfile.id}
            onUpdate={(educations) => handleInlineUpdate({ educations })}
            embedded
          />
        );

      case 'SKILLS':
        return (
          <SkillsSection
            skills={draftProfile.skills}
            skillGroups={draftProfile.skillGroups}
            profileId={draftProfile.id}
            onUpdate={(skills, skillGroups) => handleInlineUpdate({ skills, skillGroups })}
            embedded
          />
        );

      case 'PROJECTS':
        return (
          <ProjectsSection
            projects={draftProfile.projects}
            profileId={draftProfile.id}
            onUpdate={(projects) => handleInlineUpdate({ projects })}
            embedded
          />
        );

      case 'AWARDS':
        return (
          <AwardsSection
            awards={draftProfile.awards}
            profileId={draftProfile.id}
            onUpdate={(awards: AwardType[]) => handleInlineUpdate({ awards })}
            embedded
          />
        );

      case 'CERTIFICATIONS':
        return (
          <CertificationsSection
            certifications={draftProfile.certifications}
            profileId={draftProfile.id}
            onUpdate={(certifications: Certification[]) => handleInlineUpdate({ certifications })}
            embedded
          />
        );

      case 'VOLUNTEERING':
        return <VolunteeringSection section={section} profileId={draftProfile.id} embedded />;

      case 'LANGUAGES':
        return <LanguagesSection section={section} profileId={draftProfile.id} embedded />;

      case 'PUBLICATIONS':
        return <PublicationsSection section={section} profileId={draftProfile.id} embedded />;

      case 'INTERESTS':
        return <InterestsSection section={section} profileId={draftProfile.id} embedded />;

      case 'REFERENCES':
        return <ReferencesSection section={section} profileId={draftProfile.id} embedded />;

      case 'CUSTOM':
        return <CustomSection section={section} profileId={draftProfile.id} embedded />;

      default:
        return null;
    }
  };

  // ── Sections ordered by the profile's section config ──
  const orderedSections = (draftProfile.sections || [])
    .filter((s) => !SKIPPED_SECTIONS.has(s.type))
    .sort((a, b) => a.sortOrder - b.sortOrder);

  // Split into pinned (BASIC_INFO stays at top) and draggable sections
  const pinnedSections = orderedSections.filter((s) => PINNED_SECTION_TYPES.has(s.type));
  const draggableSections = orderedSections.filter((s) => !PINNED_SECTION_TYPES.has(s.type));
  const draggableSectionIds = useMemo(
    () => draggableSections.map((s) => s.id),
    [draggableSections]
  );

  // ── Section drag-end handler ──
  const handleSectionDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      if (!over || active.id === over.id) return;

      const oldIndex = draggableSections.findIndex((s) => s.id === active.id);
      const newIndex = draggableSections.findIndex((s) => s.id === over.id);
      if (oldIndex === -1 || newIndex === -1) return;

      const reorderedDraggable = arrayMove(draggableSections, oldIndex, newIndex);
      // Rebuild full list: pinned + reordered visible + hidden/skipped sections
      const skippedSections = (draftProfile.sections || []).filter(
        (s) => SKIPPED_SECTIONS.has(s.type) && !PINNED_SECTION_TYPES.has(s.type)
      );
      const allSections = [...pinnedSections, ...reorderedDraggable, ...skippedSections];
      persistSectionOrder(allSections);
    },
    [draggableSections, pinnedSections, persistSectionOrder, draftProfile.sections]
  );

  const toggleSection = useCallback((sectionId: string) => {
    setExpandedSection((prev) => (prev === sectionId ? null : sectionId));
  }, []);

  const jumpToSection = useCallback((sectionId: string) => {
    setExpandedSection(sectionId);
    requestAnimationFrame(() => {
      document.getElementById(`section-${sectionId}`)?.scrollIntoView({
        behavior: 'smooth',
        block: 'start',
      });
    });
  }, []);

  const handleAddSection = useCallback(
    async (type: SectionType, customName?: string, title?: string) => {
      const response = await fetch('/api/profile/sections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, customName, title }),
      });

      if (!response.ok) {
        console.error('Failed to add section:', await response.text());
        return;
      }

      const newSection = (await response.json()) as ProfileSection;
      const sections = draftProfile.sections || [];
      commitInlineChange({ sections: [...sections, newSection] });
      notifyProfileUpdated();
      jumpToSection(newSection.id);
    },
    [commitInlineChange, draftProfile.sections, jumpToSection]
  );

  // ── Section visibility toggle ──
  const visibilityAbortRef = useRef<AbortController | null>(null);

  const toggleSectionVisibility = useCallback(
    async (e: React.MouseEvent, sectionId: string) => {
      e.stopPropagation(); // Don't toggle accordion expand/collapse

      const sections = draftProfile.sections || [];
      const updatedSections = sections.map((s) =>
        s.id === sectionId ? { ...s, isVisible: !(s.isVisible ?? true) } : s
      );

      // Optimistic update — immediately reflected in preview
      commitInlineChange({ sections: updatedSections });

      // Persist to backend
      visibilityAbortRef.current?.abort();
      const controller = new AbortController();
      visibilityAbortRef.current = controller;

      try {
        const response = await fetch('/api/profile/sections', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sections: updatedSections.map((s) => ({
              id: s.id,
              sortOrder: s.sortOrder,
              isVisible: s.isVisible,
            })),
          }),
          signal: controller.signal,
        });

        if (!response.ok) {
          console.error('Failed to persist section visibility:', await response.text());
          // Revert on error
          commitInlineChange({ sections });
        } else {
          notifyProfileUpdated();
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        console.error('Failed to persist section visibility:', err);
        commitInlineChange({ sections });
      }
    },
    [draftProfile.sections, commitInlineChange]
  );
  // ── Full-panel edit mode: show only the focused entry editor ──
  if (editingEntry) {
    const section = orderedSections.find((s) => s.id === editingEntry.sectionId);
    const title = SECTION_TITLES[editingEntry.sectionType] || section?.title || 'Edit';

    return (
      <div className="px-1">
        <button
          type="button"
          onClick={handleBackFromEntry}
          className="-ml-2 inline-flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.04] hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4 shrink-0" />
          <span>Back to {title}</span>
        </button>
        <div className="mt-8">
          {renderSectionEditor(editingEntry.sectionType, editingEntry.entryId)}
        </div>
      </div>
    );
  }

  // ── Normal accordion view ──

  /** Renders a single section accordion card */
  const renderSectionCard = (section: ProfileSection, dragHandle: React.ReactNode) => {
    const isExpanded = expandedSection === section.id;
    const sectionHidden = section.isVisible === false;
    const title =
      section.type === 'CUSTOM'
        ? section.title || section.customName || 'Custom Section'
        : SECTION_TITLES[section.type] || section.title;
    const showVisibilityToggle = !PINNED_SECTION_TYPES.has(section.type);
    const entryCount = getSectionEntryCount(section.type, draftProfile);
    const showSubheadingToggle =
      isExpanded &&
      SUBHEADING_SECTION_TYPES.has(section.type) &&
      (section.type !== 'CUSTOM' || section.contentType !== 'FREEFORM');
    const showGroupingToggle =
      isExpanded &&
      ENTRY_GROUPING_SECTION_TYPES.has(section.type) &&
      (section.type !== 'CUSTOM' || section.contentType !== 'FREEFORM');
    const showConciseControl =
      isExpanded &&
      CONCISE_LAYOUT_SECTION_TYPES.has(section.type) &&
      (section.type !== 'CUSTOM' || section.contentType !== 'FREEFORM');
    const subheadingsOn = isSubHeadingsEnabled(section.subHeadings);
    const subheadingSwitchId = `subheadings-${section.id}`;

    return (
      <section
        key={section.id}
        id={`section-${section.id}`}
        data-section-type={section.type}
        className="group/section scroll-mt-16"
      >
        <div
          className={cn(
            'overflow-hidden rounded-2xl transition-colors duration-150',
            isExpanded ? 'bg-muted/50' : 'hover:bg-muted/35',
            sectionHidden && 'opacity-50'
          )}
        >
          <div className="flex w-full items-center gap-2 px-2 py-3.5 sm:px-3">
            {dragHandle}
            <button
              type="button"
              onClick={() => toggleSection(section.id)}
              className="min-w-0 flex-1 py-0.5 text-left"
            >
              <span className="block truncate text-[15px] font-medium tracking-[-0.01em]">
                {title}
              </span>
            </button>
            {entryCount !== null && (
              <span className="shrink-0 pr-1 text-xs tabular-nums text-muted-foreground/55">
                {entryCount}
              </span>
            )}
            {showVisibilityToggle && (
              <span
                role="button"
                tabIndex={0}
                onClick={(e) => toggleSectionVisibility(e, section.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    toggleSectionVisibility(e as unknown as React.MouseEvent, section.id);
                  }
                }}
                className="builder-quiet-btn"
                title={sectionHidden ? 'Show on resume' : 'Hide from resume'}
              >
                {sectionHidden ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </span>
            )}
            <button
              type="button"
              onClick={() => toggleSection(section.id)}
              className="builder-quiet-btn"
              aria-label={isExpanded ? `Collapse ${title}` : `Expand ${title}`}
            >
              <ChevronDown
                className={cn(
                  'h-4 w-4 transition-transform duration-200',
                  isExpanded && 'rotate-180'
                )}
              />
            </button>
          </div>

          <AnimatePresence initial={false}>
            {isExpanded && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.2, ease: 'easeInOut' }}
                className="overflow-hidden"
              >
                <div className="px-2 pb-6 sm:px-3">
                  <div className="ml-8 space-y-5">
                    {(showSubheadingToggle || showGroupingToggle || showConciseControl) && (
                      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
                        {showSubheadingToggle && (
                          <div className="flex items-center gap-2">
                            <Switch
                              id={subheadingSwitchId}
                              checked={subheadingsOn}
                              onCheckedChange={(checked) =>
                                handleSubHeadingsToggle(section, checked)
                              }
                              aria-label="Sub-headings"
                            />
                            <Label
                              htmlFor={subheadingSwitchId}
                              className="cursor-pointer text-xs font-medium text-muted-foreground"
                            >
                              Sub-headings
                            </Label>
                          </div>
                        )}
                        {showGroupingToggle && (
                          <EntryGroupingControl
                            value={section.entryGrouping}
                            onChange={(mode) => persistEntryGrouping(section.id, mode)}
                          />
                        )}
                        {showConciseControl && (
                          <ConciseLayoutControl
                            sectionType={section.type}
                            value={section.conciseLayout}
                            onChange={(layout) => persistConciseLayout(section.id, layout)}
                          />
                        )}
                      </div>
                    )}
                    {ENTRY_SECTIONS.has(section.type)
                      ? renderEntryList(section)
                      : renderSection(section)}
                    <FormSaveBar
                      show={FORM_SECTION_TYPES.has(section.type)}
                      canSave={hasFormChanges}
                      isSaving={isSaving}
                      onSave={handleFormSectionSave}
                      onDiscard={handleFormSectionDiscard}
                      sticky={false}
                      variant="entry"
                    />
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </section>
    );
  };

  return (
    <>
      <AlertDialog
        open={showDiscardWarning}
        onOpenChange={(open) => !open && handleCancelDiscard()}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard unsaved changes?</AlertDialogTitle>
            <AlertDialogDescription>
              You have unsaved edits in this section. Discarding will permanently remove them.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={handleCancelDiscard}>Keep Editing</AlertDialogCancel>
            <AlertDialogAction onClick={handleConfirmDiscard}>Discard Changes</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={!!pendingEntryDelete}
        onOpenChange={(open) => {
          if (!open && !isDeletingEntry) setPendingEntryDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Delete{' '}
              {(pendingEntryDelete && ENTRY_SINGULAR[pendingEntryDelete.sectionType]) || 'item'}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingEntryDelete
                ? `"${pendingEntryDelete.title}" will be removed from your resume. This can't be undone.`
                : "This item will be removed from your resume. This can't be undone."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDeletingEntry}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void handleConfirmEntryDelete();
              }}
              disabled={isDeletingEntry}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {isDeletingEntry ? 'Deleting...' : 'Delete'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <div className="space-y-2">
        {/* Pinned sections (BASIC_INFO) — always at top, not draggable */}
        {pinnedSections.map((section) =>
          renderSectionCard(section, <span className="flex h-8 w-6 shrink-0" aria-hidden />)
        )}

        {/* Draggable body sections */}
        <DndContext
          id={SECTION_DND_CONTEXT_ID}
          sensors={sectionSensors}
          collisionDetection={closestCenter}
          onDragEnd={handleSectionDragEnd}
          modifiers={[restrictToVerticalAxis, restrictToParentElement]}
        >
          <SortableContext items={draggableSectionIds} strategy={verticalListSortingStrategy}>
            <div className="space-y-2">
              {draggableSections.map((section) => (
                <SortableSectionCard key={section.id} id={section.id}>
                  {(dragHandle) => renderSectionCard(section, dragHandle)}
                </SortableSectionCard>
              ))}
            </div>
          </SortableContext>
        </DndContext>

        <div className="px-2 pt-6 sm:px-3">
          <AddSectionDialog
            existingSections={draftProfile.sections || []}
            onAdd={handleAddSection}
          />
        </div>
      </div>
    </>
  );
}
