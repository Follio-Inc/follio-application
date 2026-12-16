import { LinkType } from '@prisma/client';
import { z } from 'zod';

import {
  ApplyDraftSchema,
  ProposeExperienceSchema,
  ProposeProjectSchema,
  ProposeSummarySchema,
} from '@/lib/ai-connector/operations';
import {
  GetGithubReadmeSchema,
  GetGithubReposSchema,
  MAX_GITHUB_REPOS,
} from '@/lib/ai-connector/github-repos';
import {
  AnalyzeResumeSchema,
  ListRewriteProposalsSchema,
  ProposeResumeRewriteSchema,
} from '@/lib/ai-connector/resume-analysis';
import { ImportResumeSchema, RESUME_IMPORT_LIMITS } from '@/lib/ai-connector/resume-import';
import {
  DeleteResumeItemSchema,
  MAX_SKILLS,
  RESUME_SECTIONS,
  SaveResumeItemSchema,
  SetResumeSkillsSchema,
  UpdateResumeHeaderSchema,
} from '@/lib/ai-connector/section-edits';
import {
  ResumeEditSelectionSchema,
  SuggestResumeEditsSchema,
} from '@/lib/ai-connector/resume-edits';
import {
  CloneResumeSchema,
  CreateResumeSchema,
  DeleteResumesSchema,
  DownloadResumeSchema,
  MAX_RESUMES_PER_DELETE,
  RESUME_ID_DESCRIPTION,
  RenameResumeSchema,
  RESUME_DOWNLOAD_LAYOUTS,
  ResumeRefSchema,
} from '@/lib/ai-connector/resume-target';
import { RESUME_EDIT_LIMITS } from '@/lib/resume-edit/types';
import { ANALYSIS_FOCUSES } from '@/lib/resume-analysis/focus';
import { ORCHESTRATOR_MODES } from '@/services/agents/resume/orchestrator.agent';
import { ROLE_PROFILE_OPTIONS } from '@/lib/role-profiles/profiles';

import type { AiConnectorScope } from '@/lib/ai-connector/scopes';

import { RESUME_LIST_VIEW_URI } from './apps/pages';

export type JsonSchema = Record<string, unknown>;

export interface McpToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface McpToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: McpToolAnnotations;
  requiredScope: AiConnectorScope;
  /** The ui:// page hosts like claude.ai show with this tool's result (see lib/mcp/apps). */
  ui?: string;
  /** Hidden from the model by hosts that support MCP Apps: only an app page calls it. */
  appOnly?: boolean;
}

function objectSchema(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

const resumeIdProperty: JsonSchema = {
  type: 'string',
  description: RESUME_ID_DESCRIPTION,
};

function withResumeId(
  properties: Record<string, JsonSchema> = {},
  required: string[] = []
): JsonSchema {
  return objectSchema({ resumeId: resumeIdProperty, ...properties }, ['resumeId', ...required]);
}

function defineTool(
  tool: Omit<McpToolDefinition, 'annotations'> & {
    readOnly: boolean;
    destructive?: boolean;
    /** True when the tool reaches a service outside Follio (like GitHub). */
    openWorld?: boolean;
  }
): McpToolDefinition {
  const { readOnly, destructive = false, openWorld = false, ...rest } = tool;
  return {
    ...rest,
    annotations: {
      title: rest.title,
      readOnlyHint: readOnly,
      destructiveHint: readOnly ? false : destructive,
      idempotentHint: false,
      openWorldHint: openWorld,
    },
  };
}

// our plain list of tools, no MCP code in it. Each entry just describes a tool
export const MCP_TOOLS: McpToolDefinition[] = [
  defineTool({
    name: 'list_resumes',
    title: 'List resumes',
    description:
      "List the user's Follio resumes (id, title, handle, headline). Call this first. Then pass resumeId on every other tool. Never guess which resume they meant, and never use isActive as a default.",
    inputSchema: objectSchema({}),
    requiredScope: 'follio.read',
    readOnly: true,
    ui: RESUME_LIST_VIEW_URI, // where we define the tool.ui
  }),
  defineTool({
    name: 'get_resume',
    title: 'Read a resume',
    description:
      'Read one resume: name, headline, summary, experience, education, skills, and projects. Requires resumeId from list_resumes.',
    inputSchema: withResumeId(),
    requiredScope: 'follio.read',
    readOnly: true,
  }),
  defineTool({
    name: 'create_resume',
    title: 'Create a resume',
    description:
      'Create a new blank Follio resume. Optional title. Returns resumeId — pass that on later tools. Does not change the original resumes or the resume open in the Follio builder. The new resume starts private.',
    inputSchema: objectSchema({
      title: { type: 'string', description: 'Name for the new resume, e.g. "Stripe PM".' },
    }),
    requiredScope: 'follio.draft',
    readOnly: false,
  }),
  defineTool({
    name: 'clone_resume',
    title: 'Clone a resume',
    description:
      'Copy one resume into a new resume. Requires resumeId of the source. Optional title for the copy. Returns the new resumeId — use that for later edits. The original is unchanged. Does not switch the resume open in the Follio builder. The copy starts private.',
    inputSchema: withResumeId({
      title: { type: 'string', description: 'Name for the copy, e.g. "Stripe PM".' },
    }),
    requiredScope: 'follio.draft',
    readOnly: false,
  }),
  defineTool({
    name: 'import_resume',
    title: 'Import a resume file',
    description:
      'Create a new Follio resume from a resume file the user shared in this chat (PDF, Word, image or pasted text). Read the file yourself and pass what it says. Copy names, dates, roles and bullets exactly as written: do not invent, reword, improve or fill in anything that is not in the file, and leave out fields the file does not have. Before calling, show the user what you extracted and ask them to confirm. Every role needs a start date: if one is missing, ask the user. Always creates a new resume (no resumeId), so existing resumes and the resume open in the Follio builder do not change. The new resume starts private. Returns resumeId and how many items were imported.',
    inputSchema: objectSchema({
      title: {
        type: 'string',
        description: 'Name for the new resume. Defaults to "Imported resume".',
      },
      profile: objectSchema({
        firstName: { type: 'string' },
        middleName: { type: 'string' },
        lastName: { type: 'string' },
        headline: { type: 'string', description: 'The title line under the name, if any.' },
        summary: { type: 'string', description: 'The summary or objective section, if any.' },
        location: { type: 'string', description: 'e.g. "San Francisco, CA".' },
      }),
      contactInfo: objectSchema({
        email: { type: 'string' },
        phone: { type: 'string' },
      }),
      experiences: {
        type: 'array',
        maxItems: RESUME_IMPORT_LIMITS.experiences,
        description: 'Work experience, in the order the resume lists it.',
        items: objectSchema(
          {
            company: { type: 'string' },
            role: { type: 'string' },
            location: { type: 'string' },
            startDate: { type: 'string', description: 'YYYY-MM, YYYY-MM-DD or YYYY.' },
            endDate: {
              type: 'string',
              description: 'YYYY-MM, YYYY-MM-DD or YYYY. Use "Present" for a current role.',
            },
            isCurrent: { type: 'boolean' },
            bullets: {
              type: 'array',
              maxItems: RESUME_IMPORT_LIMITS.bullets,
              items: { type: 'string' },
              description: 'The bullet points, word for word.',
            },
          },
          ['company', 'role', 'startDate']
        ),
      },
      educations: {
        type: 'array',
        maxItems: RESUME_IMPORT_LIMITS.educations,
        items: objectSchema(
          {
            institution: { type: 'string' },
            degree: { type: 'string', description: 'e.g. "B.S."' },
            fieldOfStudy: { type: 'string', description: 'e.g. "Computer Science".' },
            location: { type: 'string' },
            startDate: { type: 'string' },
            endDate: { type: 'string', description: 'Graduation date, or "Present".' },
            gpa: { type: 'string' },
          },
          ['institution']
        ),
      },
      projects: {
        type: 'array',
        maxItems: RESUME_IMPORT_LIMITS.projects,
        items: objectSchema(
          {
            name: { type: 'string' },
            description: { type: 'string' },
            url: { type: 'string' },
            technologies: { type: 'array', items: { type: 'string' } },
            startDate: { type: 'string' },
            endDate: { type: 'string' },
          },
          ['name']
        ),
      },
      skills: {
        type: 'array',
        maxItems: RESUME_IMPORT_LIMITS.skills,
        items: { type: 'string' },
        description: 'One skill per item, e.g. ["Python", "React"].',
      },
      links: {
        type: 'array',
        maxItems: RESUME_IMPORT_LIMITS.links,
        items: objectSchema(
          {
            url: { type: 'string', description: 'e.g. "github.com/name" or a full link.' },
            type: {
              type: 'string',
              enum: Object.values(LinkType),
              description: 'Optional. Guessed from the link when left out.',
            },
            label: { type: 'string' },
          },
          ['url']
        ),
      },
      certifications: {
        type: 'array',
        maxItems: RESUME_IMPORT_LIMITS.certifications,
        items: objectSchema(
          {
            name: { type: 'string' },
            issuer: { type: 'string' },
            date: { type: 'string' },
          },
          ['name']
        ),
      },
    }),
    requiredScope: 'follio.draft',
    readOnly: false,
  }),
  defineTool({
    name: 'download_resume',
    title: 'Download a resume as PDF',
    description:
      'Get a link that downloads one resume as a PDF, in its Follio style. Requires resumeId from list_resumes. Optional layout: "letter" (default), "a4", or "continuous" (one long page). The link works for 10 minutes without signing in, and anyone with it can download that PDF, so give it only to the user. If it expires, call this again.',
    inputSchema: withResumeId({
      layout: {
        type: 'string',
        enum: [...RESUME_DOWNLOAD_LAYOUTS],
        description: 'Page size: "letter" (default), "a4", or "continuous".',
      },
    }),
    requiredScope: 'follio.read',
    readOnly: true,
  }),
  defineTool({
    name: 'open_in_builder',
    title: 'Open a resume in Follio',
    description:
      'Make one resume the resume the Follio website builder shows, and get the builder link (builderUrl). Use when the user wants to open or edit a resume on Follio themselves. Requires resumeId from list_resumes. Does not change the resume itself.',
    inputSchema: withResumeId(),
    requiredScope: 'follio.draft',
    readOnly: false,
  }),
  defineTool({
    name: 'rename_resume',
    title: 'Rename a resume',
    description:
      "Change the title of one resume. Requires resumeId from list_resumes and the new title. Only the title changes: the content, handle, and links stay the same. Titles must be unique among the user's resumes; if the title is taken, nothing changes, so ask the user for a different one.",
    inputSchema: withResumeId(
      {
        title: { type: 'string', description: 'The new title, e.g. "Stripe PM".' },
      },
      ['title']
    ),
    requiredScope: 'follio.apply',
    readOnly: false,
  }),
  defineTool({
    name: 'delete_resumes',
    title: 'Delete resumes',
    description: `Permanently delete one or more of the user's resumes and everything in them. This cannot be undone. ONLY call this after the user explicitly confirms, in this conversation, exactly which resumes to delete. Pass each resume's resumeId from list_resumes and its exact title as confirmTitle; if any title does not match, nothing is deleted. Up to ${MAX_RESUMES_PER_DELETE} at a time, and the user always keeps at least one resume. If the resume open in the builder or the portfolio's resume is deleted, the result says which resume replaced it: tell the user.`,
    inputSchema: objectSchema(
      {
        resumes: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_RESUMES_PER_DELETE,
          description: 'The resumes to delete, each with its exact title.',
          items: objectSchema(
            {
              resumeId: resumeIdProperty,
              confirmTitle: {
                type: 'string',
                description:
                  'The exact title of this resume, as list_resumes shows it and the user confirmed.',
              },
            },
            ['resumeId', 'confirmTitle']
          ),
        },
      },
      ['resumes']
    ),
    requiredScope: 'follio.apply',
    readOnly: false,
    destructive: true,
  }),
  defineTool({
    name: 'list_drafts',
    title: 'List drafts',
    description:
      'List pending AI edit drafts for one resume. These have not been applied to the live Follio yet.',
    inputSchema: withResumeId(),
    requiredScope: 'follio.read',
    readOnly: true,
  }),
  defineTool({
    name: 'propose_summary',
    title: 'Propose headline or summary',
    description:
      'Propose a headline and/or summary update on one resume. Saves to a draft, replacing any headline or summary proposed earlier in it, so call it again to revise. Does not change the live Follio until apply_draft.',
    inputSchema: withResumeId({
      headline: { type: 'string', description: 'Short professional headline' },
      summary: { type: 'string', description: 'About / summary paragraph' },
    }),
    requiredScope: 'follio.draft',
    readOnly: false,
  }),
  defineTool({
    name: 'propose_experience',
    title: 'Propose a role',
    description:
      'Propose adding a work experience to one resume. Saves to a draft. Does not change the live Follio until apply_draft.',
    inputSchema: withResumeId(
      {
        company: { type: 'string' },
        role: { type: 'string' },
        startDate: { type: 'string', description: 'YYYY-MM or YYYY-MM-DD' },
        endDate: { type: 'string', description: 'YYYY-MM or YYYY-MM-DD. Omit if current.' },
        isCurrent: { type: 'boolean' },
        location: { type: 'string' },
        bullets: { type: 'array', items: { type: 'string' } },
      },
      ['company', 'role', 'startDate']
    ),
    requiredScope: 'follio.draft',
    readOnly: false,
  }),
  defineTool({
    name: 'get_github_repos',
    title: 'List GitHub repos',
    description: `List a GitHub user's public repositories (most stars first, then most recently updated; no forks or archived repos), to add as projects. Accepts a username, @username, or github.com profile link; ask the user for theirs if you don't know it. Saves nothing. Show the user the repos and let them choose. For each one they pick, call get_github_readme, then propose_project on the resume they named (title, description, url: repoUrl or website, techStack from language and topics), and apply_draft once they confirm. Use get_resume first to skip projects the resume already has. Optional limit: 1–${MAX_GITHUB_REPOS} (default 15).`,
    inputSchema: objectSchema(
      {
        username: { type: 'string', description: 'GitHub username or profile link' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_GITHUB_REPOS,
          description: 'How many repos to return (default 15)',
        },
      },
      ['username']
    ),
    requiredScope: 'follio.read',
    readOnly: true,
    openWorld: true,
  }),
  defineTool({
    name: 'get_github_readme',
    title: 'Read a GitHub repo README',
    description:
      "Read one public repo's README, after the user picks that repo from get_github_repos. Returns readmeSummary (its first paragraph, which Follio's website import uses as the description) and readmeExcerpt (more of the README). Saves nothing. Write the project's description and highlights only from this text and the user's words, then call propose_project. If found is false, ask the user what the project does instead of guessing.",
    inputSchema: objectSchema(
      {
        username: { type: 'string', description: 'GitHub username or profile link' },
        repo: { type: 'string', description: 'Repo name, as get_github_repos returned it' },
      },
      ['username', 'repo']
    ),
    requiredScope: 'follio.read',
    readOnly: true,
    openWorld: true,
  }),
  defineTool({
    name: 'propose_project',
    title: 'Propose a project',
    description:
      'Propose adding a project to one resume. Saves to a draft. Does not change the live Follio until apply_draft.',
    inputSchema: withResumeId(
      {
        title: { type: 'string' },
        description: { type: 'string' },
        url: { type: 'string' },
        techStack: { type: 'array', items: { type: 'string' } },
        highlights: { type: 'array', items: { type: 'string' } },
      },
      ['title']
    ),
    requiredScope: 'follio.draft',
    readOnly: false,
  }),
  defineTool({
    name: 'apply_draft',
    title: 'Apply a draft',
    description:
      "Apply a pending draft to that resume's live Follio. ONLY call this after the user explicitly confirms the changes in this conversation. If they have not confirmed, summarize the draft instead.",
    inputSchema: withResumeId(
      {
        draftId: { type: 'string' },
      },
      ['draftId']
    ),
    requiredScope: 'follio.apply',
    readOnly: false,
    destructive: true,
  }),
  defineTool({
    name: 'discard_draft',
    title: 'Discard a draft',
    description: 'Discard a pending draft on one resume without applying it.',
    inputSchema: withResumeId(
      {
        draftId: { type: 'string' },
      },
      ['draftId']
    ),
    requiredScope: 'follio.draft',
    readOnly: false,
  }),
  defineTool({
    name: 'get_resume_lines',
    title: 'Read resume lines',
    description:
      'Read the editable lines of one resume, each with a ref: "H" (headline), "S" (summary), "E1.2" (role 1, bullet 2). Also returns writingGuide (the step-by-step playbooks Follio uses for each kind of edit) and scores (writing checks with the lines that fail them). Call this before suggest_resume_edits.',
    inputSchema: withResumeId(),
    requiredScope: 'follio.read',
    readOnly: true,
  }),
  defineTool({
    name: 'suggest_resume_edits',
    title: 'Suggest line edits',
    description: `Suggest line edits on one resume by ref: rewrite a line, add a bullet after one (ref "E1.2+", or "E1.0+" to put it first), or remove a bullet (remove: true). Saves them for review; the resume does not change. Follio removes edits that add tools, names, titles, or numbers the resume and the user never stated, turns unstated numbers into a [__] blank, adds at most ${RESUME_EDIT_LIMITS.maxNewBulletsPerRole} bullets per role, and keeps at least ${RESUME_EDIT_LIMITS.minBulletsPerRole} bullets in every role. Show the user each before/after, then call apply_resume_edits once they confirm.`,
    inputSchema: withResumeId(
      {
        request: {
          type: 'string',
          description: 'What the user asked for, in their words.',
        },
        userFacts: {
          type: 'string',
          description:
            'Facts the user told you in this conversation that the resume does not show yet (numbers, tools, results). Only what they actually said.',
        },
        jobDescription: {
          type: 'string',
          description: 'Job posting to tailor to, if any. Used for emphasis, never as facts.',
        },
        changes: {
          type: 'array',
          items: objectSchema(
            {
              ref: {
                type: 'string',
                description: 'A ref from get_resume_lines. End it with + to add a bullet after it.',
              },
              text: {
                type: 'string',
                description: 'The full new text for that line. Omit when removing.',
              },
              remove: { type: 'boolean', description: 'true to remove this bullet' },
              reason: { type: 'string', description: 'One short line on why' },
            },
            ['ref']
          ),
        },
      },
      ['request', 'changes']
    ),
    requiredScope: 'follio.draft',
    readOnly: false,
  }),
  defineTool({
    name: 'apply_resume_edits', //apply/undo resume edits are for editing just 1 line/bullet, but apply draft is for adding a whole new section.
    title: 'Apply line edits',
    description:
      'Write suggested line edits to that resume. ONLY call this after the user confirms in this conversation. Omit changeIds to apply every open suggestion in the session. Lines with a [__] blank are not applied. Every applied change can be undone.',
    inputSchema: withResumeId(
      {
        sessionId: { type: 'string' },
        changeIds: { type: 'array', items: { type: 'string' } },
      },
      ['sessionId']
    ),
    requiredScope: 'follio.apply',
    readOnly: false,
    destructive: true,
  }),
  defineTool({
    name: 'undo_resume_edits',
    title: 'Undo line edits',
    description:
      'Undo applied line edits on one resume. Omit changeIds to undo everything applied from the session. Lines the user has edited since are kept as they are.',
    inputSchema: withResumeId(
      {
        sessionId: { type: 'string' },
        changeIds: { type: 'array', items: { type: 'string' } },
      },
      ['sessionId']
    ),
    requiredScope: 'follio.apply',
    readOnly: false,
    destructive: true,
  }),
  defineTool({
    name: 'analyze_resume',
    title: 'Analyze a resume',
    description:
      'Run Follio’s resume analysis agents over one resume and get back their report. ' +
      'Requires resumeId from list_resumes. Choose focus: "general" (how the resume is ' +
      'written — empty sections, bullet substance, measurable results), "jd" (score it ' +
      'against a job description you pass as jobDescription), "keywords" (same job ' +
      'description, reported keyword-first: which terms are missing and which are present ' +
      'but not listed as skills), or "role" (check it against a target role such as ' +
      '"product-manager", passed as targetRole). Read-only: it never changes the resume and ' +
      'cannot propose or apply edits. Scores, matched skills, keyword lists and competency ' +
      'coverage are computed by Follio, not written by a model — report them as given ' +
      'and do not recalculate them. One run takes several seconds.',
    inputSchema: withResumeId({
      focus: {
        type: 'string',
        enum: [...ANALYSIS_FOCUSES],
        description:
          'Which analysis to run: "general" (default), "jd", "keywords", or "role". ' +
          '"jd" and "keywords" need jobDescription; "role" needs targetRole.',
      },
      jobDescription: {
        type: 'string',
        description:
          'The job posting to evaluate against, in full. Required for focus "jd" and ' +
          '"keywords", and rejected for the others.',
      },
      targetRole: {
        type: 'string',
        description: `The role to evaluate against. Required for focus "role", and rejected for the others. One of: ${ROLE_PROFILE_OPTIONS.map((option) => option.id).join(', ')}.`,
      },
    }),
    requiredScope: 'follio.read',
    readOnly: true,
  }),
  defineTool({
    name: 'propose_resume_rewrite',
    title: 'Propose verified resume rewrites',
    description:
      'Run Follio\u2019s Rewrite and Verification agents over one resume and store the suggestions ' +
      'they produce. Requires resumeId from list_resumes. Optional mode: "general" (default), ' +
      '"jd" (pass jobDescription) or "role" (pass targetRole) \u2014 the context the rewrite ' +
      'aims at. NOTHING IS CHANGED: this writes suggestions to a review list, never to the ' +
      'resume. Each suggestion comes back with the original text, the proposed text, and the ' +
      'Verification Agent\u2019s verdict; only a proposal it approved can ever be applied, and ' +
      'applying is done by the user in Follio, not through this connection. Show the user every ' +
      'before/after and the verdict. This is the most expensive Follio operation and takes tens ' +
      'of seconds \u2014 pass idempotencyKey so a retry returns the first result instead of ' +
      'paying twice.',
    inputSchema: withResumeId({
      mode: {
        type: 'string',
        enum: [...ORCHESTRATOR_MODES],
        description:
          'The context to rewrite for: "general" (default), "jd", or "role". ' +
          '"jd" needs jobDescription; "role" needs targetRole.',
      },
      jobDescription: {
        type: 'string',
        description: 'The job posting to aim the rewrite at. Required for mode "jd".',
      },
      targetRole: {
        type: 'string',
        description: `The role to aim the rewrite at. Required for mode "role". One of: ${ROLE_PROFILE_OPTIONS.map((option) => option.id).join(', ')}.`,
      },
      idempotencyKey: {
        type: 'string',
        description:
          'A key you choose for this request, 8-200 characters. Sending the same key again ' +
          'returns the batch the first call stored instead of running and billing again.',
      },
    }),
    requiredScope: 'follio.draft',
    readOnly: false,
  }),
  defineTool({
    name: 'list_rewrite_proposals',
    title: 'Read stored rewrite proposals',
    description:
      'Read back the rewrite suggestions already stored for one resume by propose_resume_rewrite. ' +
      'Requires resumeId from list_resumes. Called without batchId it lists the batches on that ' +
      'resume with their counts; call it again with one batchId to read that batch\u2019s ' +
      'proposals \u2014 each with the original text, the proposed text, the Verification ' +
      'Agent\u2019s verdict, what the user decided, its review state, and whether the resume ' +
      'has changed underneath it. Reads only: it runs no agent, costs nothing, and changes ' +
      'neither the resume nor any proposal. Use it to show the user where a rewrite stands; ' +
      'approving and applying are done in Follio, not here.',
    inputSchema: withResumeId({
      batchId: {
        type: 'string',
        description:
          'A batchId from a previous propose_resume_rewrite result, or from the batches this ' +
          'tool lists. Omit it to list the batches first.',
      },
    }),
    requiredScope: 'follio.read',
    readOnly: true,
  }),
  defineTool({
    name: 'list_resume_edits',
    title: 'List line edits',
    description:
      'List recent suggestion sets for one resume, from this chat and from Follio, with each change and its status.',
    inputSchema: withResumeId(),
    requiredScope: 'follio.read',
    readOnly: true,
  }),

  // SECTION EDITING: called by the Follio app's Edit forms when the user clicks Save (see
  // lib/mcp/apps/resume-list-view.ts). App-only, so claude.ai hides them from the model: the
  // model edits through drafts and suggested edits, which the user approves.
  defineTool({
    name: 'update_resume_header',
    title: 'Save resume header',
    description:
      "Used by the Follio app's Edit form. Saves the name, headline, location or summary of one resume. Only the fields passed change; an empty string clears a field.",
    inputSchema: withResumeId({
      firstName: { type: 'string' },
      middleName: { type: 'string' },
      lastName: { type: 'string' },
      headline: { type: 'string' },
      location: { type: 'string' },
      summary: { type: 'string' },
    }),
    requiredScope: 'follio.apply',
    readOnly: false,
    appOnly: true,
  }),
  defineTool({
    name: 'save_resume_item',
    title: 'Save a resume entry',
    description:
      "Used by the Follio app's Edit forms. Adds a role, school or project to one resume (no itemId), or saves changes to one (with its itemId from get_resume). Dates are YYYY-MM.",
    inputSchema: withResumeId(
      {
        section: { type: 'string', enum: [...RESUME_SECTIONS] },
        itemId: { type: 'string', description: 'The entry to change. Leave out to add one.' },
        item: {
          type: 'object',
          description:
            'experience: company, role, location, startDate, endDate, isCurrent, bullets. education: institution, degree, fieldOfStudy, startDate, endDate, isCurrent. project: title, description, url, techStack, highlights.',
        },
      },
      ['section', 'item']
    ),
    requiredScope: 'follio.apply',
    readOnly: false,
    appOnly: true,
  }),
  defineTool({
    name: 'delete_resume_item',
    title: 'Delete a resume entry',
    description:
      "Used by the Follio app's Delete button, after the user confirms. Deletes one role, school or project from one resume.",
    inputSchema: withResumeId(
      {
        section: { type: 'string', enum: [...RESUME_SECTIONS] },
        itemId: { type: 'string', description: 'The entry to delete, from get_resume.' },
      },
      ['section', 'itemId']
    ),
    requiredScope: 'follio.apply',
    readOnly: false,
    destructive: true,
    appOnly: true,
  }),
  defineTool({
    name: 'set_resume_skills',
    title: 'Save resume skills',
    description:
      "Used by the Follio app's Edit form. Makes one resume's visible skills match this list: new names are added, missing ones removed. Hidden skills are kept.",
    inputSchema: withResumeId(
      {
        skills: {
          type: 'array',
          maxItems: MAX_SKILLS,
          items: { type: 'string' },
        },
      },
      ['skills']
    ),
    requiredScope: 'follio.apply',
    readOnly: false,
    destructive: true,
    appOnly: true,
  }),
];

export const toolInputSchemas = {
  list_resumes: z.object({}).passthrough(),
  get_resume: ResumeRefSchema,
  create_resume: CreateResumeSchema,
  clone_resume: CloneResumeSchema,
  import_resume: ImportResumeSchema,
  download_resume: DownloadResumeSchema,
  open_in_builder: ResumeRefSchema,
  rename_resume: RenameResumeSchema,
  delete_resumes: DeleteResumesSchema,
  list_drafts: ResumeRefSchema,
  get_github_repos: GetGithubReposSchema,
  get_github_readme: GetGithubReadmeSchema,
  propose_summary: ProposeSummarySchema.and(ResumeRefSchema),
  propose_experience: ProposeExperienceSchema.and(ResumeRefSchema),
  propose_project: ProposeProjectSchema.and(ResumeRefSchema),
  apply_draft: ApplyDraftSchema.and(ResumeRefSchema),
  discard_draft: ApplyDraftSchema.and(ResumeRefSchema),
  get_resume_lines: ResumeRefSchema,
  analyze_resume: AnalyzeResumeSchema,
  propose_resume_rewrite: ProposeResumeRewriteSchema,
  list_rewrite_proposals: ListRewriteProposalsSchema,
  suggest_resume_edits: SuggestResumeEditsSchema.and(ResumeRefSchema),
  apply_resume_edits: ResumeEditSelectionSchema.and(ResumeRefSchema),
  undo_resume_edits: ResumeEditSelectionSchema.and(ResumeRefSchema),
  list_resume_edits: ResumeRefSchema,
  update_resume_header: UpdateResumeHeaderSchema,
  save_resume_item: SaveResumeItemSchema,
  delete_resume_item: DeleteResumeItemSchema,
  set_resume_skills: SetResumeSkillsSchema,
} as const;

export type McpToolName = keyof typeof toolInputSchemas;
