'use client';

import {
  Briefcase,
  Check,
  Hash,
  Scissors,
  Sparkles,
  Target,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useId, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import {
  EDIT_PRESETS,
  explainBrief,
  RESUME_EDIT_LIMITS,
  type EditPresetId,
  type EditScope,
  type ResumeEditBrief,
} from '@/lib/resume-edit/types';
import { cn } from '@/lib/utils';

export interface ComposerExperience {
  id: string;
  label: string;
}

interface AiEditComposerProps {
  experiences: ComposerExperience[];
  /** Prefills the form, e.g. when the user goes back to change their last request. */
  initialBrief?: ResumeEditBrief | null;
  onSubmit: (brief: ResumeEditBrief) => void;
}

const EXPERIENCE_PREFIX = 'role:';

const PRESET_ICONS: Record<EditPresetId, LucideIcon> = {
  quantify: Hash,
  concise: Scissors,
  verbs: Zap,
  outcomes: Target,
};

function scopeToValue(scope: EditScope | undefined, experiences: ComposerExperience[]): string {
  if (scope?.kind === 'summary') return 'summary';
  if (scope?.kind === 'experience' && experiences.some((item) => item.id === scope.experienceId)) {
    return `${EXPERIENCE_PREFIX}${scope.experienceId}`;
  }
  return 'all';
}

function valueToScope(value: string): EditScope {
  if (value === 'summary') return { kind: 'summary' };
  if (value.startsWith(EXPERIENCE_PREFIX)) {
    return { kind: 'experience', experienceId: value.slice(EXPERIENCE_PREFIX.length) };
  }
  return { kind: 'all' };
}

/**
 * Quick suggestions for the writing itself. Scoring and job postings live in
 * the checks; this form only says what to change and where.
 */
export function AiEditComposer({ experiences, initialBrief, onSubmit }: AiEditComposerProps) {
  const ids = useId();
  const [instructions, setInstructions] = useState(initialBrief?.instructions ?? '');
  const [presets, setPresets] = useState<EditPresetId[]>(initialBrief?.presets ?? []);
  const [scopeValue, setScopeValue] = useState(() =>
    scopeToValue(initialBrief?.scope, experiences)
  );
  // Only set when the request came from the job check, or going back to change one.
  const [jobDescription, setJobDescription] = useState(initialBrief?.jobDescription ?? null);
  const [attempted, setAttempted] = useState(false);

  const brief: ResumeEditBrief = {
    jobDescription,
    instructions: instructions.trim() || null,
    presets,
    scope: valueToScope(scopeValue),
  };
  const problem = explainBrief(brief);
  const nearLimit = instructions.length > RESUME_EDIT_LIMITS.instructionsMaxChars * 0.8;

  const togglePreset = (id: EditPresetId) =>
    setPresets((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
    );

  const submit = (event?: React.FormEvent) => {
    event?.preventDefault();
    setAttempted(true);
    if (!problem) onSubmit(brief);
  };

  const submitOnShortcut = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submit();
    }
  };

  return (
    <form
      onSubmit={submit}
      onKeyDown={submitOnShortcut}
      className="space-y-3 rounded-xl border border-border/80 bg-background p-3.5"
    >
      {jobDescription && (
        <div className="flex items-center gap-2.5 rounded-lg bg-primary/[0.06] px-3 py-2">
          <Briefcase className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
          <p className="min-w-0 flex-1 text-xs text-foreground">
            Tailoring to the job posting you checked
          </p>
          <button
            type="button"
            onClick={() => setJobDescription(null)}
            className="shrink-0 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            Remove
          </button>
        </div>
      )}

      <div role="group" aria-label="What to improve" className="flex flex-wrap gap-1.5">
        {EDIT_PRESETS.map((preset) => {
          const Icon = PRESET_ICONS[preset.id];
          const on = presets.includes(preset.id);
          return (
            <button
              key={preset.id}
              type="button"
              aria-pressed={on}
              title={preset.hint}
              onClick={() => togglePreset(preset.id)}
              className={cn(
                'inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                on
                  ? 'border-primary/60 bg-primary/10 text-foreground'
                  : 'border-border/80 text-muted-foreground hover:border-border hover:text-foreground'
              )}
            >
              {on ? (
                <Check className="h-3.5 w-3.5 text-primary" strokeWidth={2.5} aria-hidden />
              ) : (
                <Icon className="h-3.5 w-3.5" aria-hidden />
              )}
              {preset.label}
            </button>
          );
        })}
      </div>

      <div className="relative">
        <label htmlFor={`${ids}-ask`} className="sr-only">
          Describe a change (optional)
        </label>
        <Textarea
          id={`${ids}-ask`}
          value={instructions}
          onChange={(event) => setInstructions(event.target.value)}
          placeholder="Or describe it: “Sound more senior”, “Mention I cut cloud costs by 30%”"
          maxLength={RESUME_EDIT_LIMITS.instructionsMaxChars}
          autoResize
          className="min-h-[64px] rounded-lg bg-background px-3 py-2.5 text-sm"
        />
        {nearLimit && (
          <span className="absolute bottom-2 right-3 text-[11px] tabular-nums text-muted-foreground">
            {instructions.length}/{RESUME_EDIT_LIMITS.instructionsMaxChars}
          </span>
        )}
      </div>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <Select value={scopeValue} onValueChange={setScopeValue}>
          <SelectTrigger aria-label="Where to suggest edits" className="h-9 rounded-lg sm:w-60">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Whole resume</SelectItem>
            <SelectItem value="summary">Headline and summary</SelectItem>
            {experiences.map((item) => (
              <SelectItem key={item.id} value={`${EXPERIENCE_PREFIX}${item.id}`}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button type="submit" size="sm" className="h-9 sm:ml-auto">
          <Sparkles className="mr-1.5 h-3.5 w-3.5" aria-hidden />
          Suggest edits
        </Button>
      </div>

      {attempted && problem && (
        <p role="alert" className="text-xs text-destructive">
          {problem}
        </p>
      )}
    </form>
  );
}
