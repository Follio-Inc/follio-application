'use client';

import { useCallback } from 'react';

import {
  persistSectionConciseLayout,
  serializeConciseLayout,
} from '@/components/section-concise-layout/concise-layout-control';
import type { ConciseLayout } from '@/lib/section-concise-layout';
import type { ProfileSection } from '@/types';

import { useBuilderStore } from './builder-store-provider';

export function usePersistSectionConciseLayout() {
  const commitInlineChange = useBuilderStore((state) => state.commitInlineChange);
  const sections = useBuilderStore((state) => state.draftProfile.sections);

  return useCallback(
    (sectionId: string, layout: ConciseLayout) => {
      const current = sections || [];
      const stored = serializeConciseLayout(layout);
      commitInlineChange({
        sections: current.map((item) =>
          item.id === sectionId
            ? { ...item, conciseLayout: stored as ProfileSection['conciseLayout'] }
            : item
        ),
      });
      void persistSectionConciseLayout(sectionId, stored).catch(() => {
        commitInlineChange({ sections: current });
      });
    },
    [commitInlineChange, sections]
  );
}
