'use client';

import { ChevronDown } from 'lucide-react';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { notifyProfileUpdated } from '@/lib/events';
import {
  CONCISE_LAYOUT_OPTIONS,
  conciseLayoutTriggerLabel,
  resolveConciseLayout,
  serializeConciseLayout,
  type ConciseLayout,
  type ConciseLayoutStored,
} from '@/lib/section-concise-layout';
import { cn } from '@/lib/utils';

export async function persistSectionConciseLayout(
  sectionId: string,
  conciseLayout: ConciseLayoutStored
): Promise<void> {
  const response = await fetch(`/api/profile/sections/${sectionId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conciseLayout }),
  });
  if (!response.ok) {
    throw new Error('Failed to save concise layout');
  }
  notifyProfileUpdated();
}

export function ConciseLayoutControl({
  sectionType,
  value,
  onChange,
}: {
  sectionType: string;
  value: unknown;
  onChange: (layout: ConciseLayout) => void;
}) {
  const layout = resolveConciseLayout(value, sectionType);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(
            'flex shrink-0 items-center gap-1 whitespace-nowrap text-xs font-medium outline-none',
            'rounded-lg px-1.5 py-1 hover:bg-foreground/[0.05] focus-visible:ring-2 focus-visible:ring-ring/40',
            layout === 'off' ? 'text-muted-foreground' : 'text-foreground'
          )}
          aria-label="Concise entry layout"
        >
          {conciseLayoutTriggerLabel(layout)}
          <ChevronDown className="h-3 w-3 opacity-70" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuLabel className="text-[11px] font-medium text-muted-foreground">
          Concise view
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={layout}
          onValueChange={(next) => {
            const match = CONCISE_LAYOUT_OPTIONS.find((option) => option.value === next);
            if (match) onChange(match.value);
          }}
        >
          {CONCISE_LAYOUT_OPTIONS.map((option) => (
            <DropdownMenuRadioItem
              key={option.value}
              value={option.value}
              className="items-start py-2"
            >
              <span className="flex flex-col gap-0.5">
                <span>{option.label}</span>
                <span className="text-[11px] font-normal leading-snug text-muted-foreground">
                  {option.description}
                </span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export { serializeConciseLayout };
