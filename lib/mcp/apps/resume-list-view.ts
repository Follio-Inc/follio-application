// MCP APP: THE RESUME LIST (runs in the browser, inside the host's sandboxed iframe, not on our server)
//

// this is the code for the UI that is actually displayed in the popup window.

// claude.ai shows this page when the AI calls list_resumes. Screen 1 is a card for each resume;
// clicking one calls get_resume and shows that resume (screen 2). The page never reads the
// database: it only gets data through tool results, and the host sends those tool calls to
// /api/mcp with the user's Follio connection, so the usual token and owner checks still apply.
//
// `npm run build:mcp-apps` bundles this file (with the ext-apps App class) into
// lib/mcp/apps/dist/resume-list-view.js, and lib/mcp/apps/pages.ts puts it inside the HTML page.

import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps';

// What list_resumes returns (listConnectorResumes in services/ai-connector.service.ts).
interface ResumeItem {
  resumeId: string;
  title: string;
  handle: string;
  headline: string | null;
  visibility: string;
  updatedAt: string;
  isActive: boolean;
}

// What get_resume returns (getConnectorProfile + toConnectorProfileView).
interface Resume {
  resumeId: string;
  title: string;
  name: string;
  firstName: string | null;
  middleName: string | null;
  lastName: string | null;
  headline: string | null;
  summary: string | null;
  location: string | null;
  experiences: {
    id: string;
    company: string;
    role: string;
    location: string | null;
    startDate: string | null;
    endDate: string | null;
    isCurrent: boolean;
    bullets: string[];
  }[];
  education: {
    id: string;
    institution: string;
    degree: string | null;
    fieldOfStudy: string | null;
    startDate: string | null;
    endDate: string | null;
    isCurrent: boolean;
  }[];
  skills: string[];
  projects: {
    id: string;
    title: string;
    description: string | null;
    url: string | null;
    techStack: string[];
    highlights: string[];
  }[];
}

interface ToolResult {
  isError?: boolean;
  content?: { type: string; text?: string }[];
}

const root = document.getElementById('app')!;

// The page's side of the connection to the host (postMessage under the hood).
const app = new App({ name: 'Follio resumes', version: '0.1.0' }, {});

/** Our tools put their result in the first text block (toolResult in lib/mcp/server.ts). */
function textOf(result: ToolResult): string {
  return result.content?.find((block) => block.type === 'text')?.text ?? '';
}

/** Makes one element. Text goes in with textContent (never innerHTML), so data can't inject HTML. */
function el(tag: string, className?: string, text?: string | null): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function showMessage(text: string) {
  root.replaceChildren(el('p', 'muted', text));
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2024-03-15" → "Mar 2024". Read from the string, so the user's time zone can't shift it. */
function monthYear(date: string | null): string {
  if (!date) return '';
  const [year, month] = date.split('-');
  return `${MONTHS[Number(month) - 1] ?? ''} ${year}`.trim();
}

function dateRange(start: string | null, end: string | null, isCurrent: boolean): string {
  const from = monthYear(start);
  const to = isCurrent ? 'Present' : monthYear(end);
  return [from, to].filter(Boolean).join(' – ');
}

/** "PUBLIC" → "Public" */
function label(value: string): string {
  return value.charAt(0) + value.slice(1).toLowerCase();
}

// SCREEN 1: one card per resume. `notice` is a line shown above the cards (e.g. after a delete).
function showList(resumes: ResumeItem[], notice?: string) {
  if (resumes.length === 0) {
    showMessage('No resumes yet. Create one in Follio, or ask Claude to create one.');
    return;
  }

  const cards = el('div', 'cards');
  for (const resume of resumes) {
    const card = el('button', 'card');
    card.setAttribute('type', 'button');

    const top = el('div', 'card-top');
    top.append(el('strong', undefined, resume.title));
    if (resume.isActive) top.append(el('span', 'badge', 'In builder'));

    card.append(
      top,
      el('span', 'muted', resume.headline || 'No headline yet'),
      el(
        'span',
        'small muted',
        `${label(resume.visibility)} · Updated ${monthYear(resume.updatedAt.slice(0, 10))}`
      )
    );
    card.addEventListener('click', () => showResume(resume.resumeId, resumes));
    cards.append(card);
  }

  root.replaceChildren(
    el('h1', undefined, 'Your resumes'),
    ...(notice ? [el('p', 'notice', notice)] : []),
    cards
  );
}

/** Reloads the list with list_resumes, e.g. after a resume was deleted. */
async function refreshList(notice?: string) {
  try {
    const result = (await app.callServerTool({
      name: 'list_resumes',
      arguments: {},
    })) as ToolResult;
    if (result.isError) throw new Error(textOf(result));
    const { resumes } = JSON.parse(textOf(result)) as { resumes: ResumeItem[] };
    showList(resumes, notice);
  } catch {
    showMessage(
      `${notice ?? ''} Ask Claude to list your resumes again to see the new list.`.trim()
    );
  }
}

/**
 * Tells the AI what the user did in the page, so it doesn't rely on the old list. The host sends
 * this with the user's next message. Not every host supports it, so a failure is ignored.
 */
async function tellModel(text: string) {
  try {
    await app.updateModelContext({ content: [{ type: 'text', text }] });
  } catch {
    // The host doesn't support model context updates; the delete still happened.
  }
}

// OPEN IN FOLLIO: open_in_builder makes this the resume the builder shows (the builder has no
// per-resume link) and returns the builder link; then the host opens it in a new tab. The iframe
// can't open tabs itself, so app.openLink asks the host (which may ask the user first).
function openButton(resume: Resume, resumes: ResumeItem[]): HTMLElement {
  const button = el('button', 'button', 'Open in Follio ↗');
  button.setAttribute('type', 'button');
  const status = el('p', 'small muted');
  const wrapper = el('div', 'action');
  wrapper.append(button, status);

  button.addEventListener('click', async () => {
    button.setAttribute('disabled', '');
    status.className = 'small muted';
    status.textContent = 'Opening…';
    try {
      const result = (await app.callServerTool({
        name: 'open_in_builder',
        arguments: { resumeId: resume.resumeId },
      })) as ToolResult;
      if (result.isError) throw new Error(textOf(result) || 'Could not open this resume.');
      const { builderUrl } = JSON.parse(textOf(result)) as { builderUrl: string };

      // The builder now shows this resume, so move the "In builder" badge in our list too.
      for (const item of resumes) item.isActive = item.resumeId === resume.resumeId;
      await tellModel(
        `The user opened “${resume.title}” in the Follio builder from the Follio app; it is now the resume open in the builder.`
      );

      const opened = await app.openLink({ url: builderUrl });
      status.textContent = opened.isError
        ? `Couldn't open a new tab. Go to ${builderUrl} — “${resume.title}” is open there.`
        : `Opened “${resume.title}” in the Follio builder.`;
    } catch (failure) {
      status.className = 'error';
      status.textContent = failure instanceof Error ? failure.message : String(failure);
    } finally {
      button.removeAttribute('disabled');
    }
  });
  return wrapper;
}

// DOWNLOAD PDF: download_resume returns a signed link that works for 10 minutes without signing
// in (lib/resume-download-link.ts); the host opens it, and the browser downloads the PDF.
function downloadButton(resume: Resume): HTMLElement {
  const button = el('button', 'button', 'Download PDF');
  button.setAttribute('type', 'button');
  const status = el('p', 'small muted');
  const wrapper = el('div', 'action');
  wrapper.append(button, status);

  button.addEventListener('click', async () => {
    button.setAttribute('disabled', '');
    status.className = 'small muted';
    status.textContent = 'Making the PDF link…';
    try {
      const result = (await app.callServerTool({
        name: 'download_resume',
        arguments: { resumeId: resume.resumeId },
      })) as ToolResult;
      if (result.isError) throw new Error(textOf(result) || 'Could not make a download link.');
      const { downloadUrl } = JSON.parse(textOf(result)) as { downloadUrl: string };

      const opened = await app.openLink({ url: downloadUrl });
      status.textContent = opened.isError
        ? `Couldn't open the link. Ask Claude to download “${resume.title}” instead.`
        : 'Downloading… The PDF can take a few seconds to make.';
    } catch (failure) {
      status.className = 'error';
      status.textContent = failure instanceof Error ? failure.message : String(failure);
    } finally {
      button.removeAttribute('disabled');
    }
  });
  return wrapper;
}

// DELETE: the button shows a confirm box inside the page (the iframe may block window.confirm).
// Clicking "Delete" there is the user's own confirmation, so the page passes the resume's real
// title as confirmTitle. delete_resumes still does every server check (owner, permission, keep one).
function deleteButton(resume: Resume): HTMLElement {
  const wrapper = el('div', 'danger-zone');
  const start = el('button', 'button danger', 'Delete resume');
  start.setAttribute('type', 'button');
  start.addEventListener('click', () =>
    wrapper.replaceChildren(confirmBox(resume, wrapper, start))
  );
  wrapper.append(start);
  return wrapper;
}

function confirmBox(resume: Resume, wrapper: HTMLElement, start: HTMLElement): HTMLElement {
  const box = el('div', 'confirm');
  const question = el('p');
  question.append(
    'Permanently delete ',
    el('strong', undefined, `“${resume.title}”`),
    '? This deletes everything in it and cannot be undone.'
  );
  const error = el('p', 'error');

  const cancel = el('button', 'button', 'Cancel');
  cancel.setAttribute('type', 'button');
  cancel.addEventListener('click', () => wrapper.replaceChildren(start));

  const confirm = el('button', 'button danger solid', 'Delete');
  confirm.setAttribute('type', 'button');
  confirm.addEventListener('click', async () => {
    confirm.setAttribute('disabled', '');
    cancel.setAttribute('disabled', '');
    confirm.textContent = 'Deleting…';
    error.textContent = '';
    try {
      const result = (await app.callServerTool({
        // if user asks to delete, the delete_resumes tool is called, which does the actual deletion on the server
        name: 'delete_resumes',
        arguments: { resumes: [{ resumeId: resume.resumeId, confirmTitle: resume.title }] },
      })) as ToolResult;
      if (result.isError) throw new Error(textOf(result) || 'Could not delete this resume.');

      const { message } = JSON.parse(textOf(result)) as { message: string };
      await tellModel(
        `The user deleted a resume with the Delete button in the Follio app. ${message}`
      );
      await refreshList(message);
    } catch (failure) {
      error.textContent = failure instanceof Error ? failure.message : String(failure);
      confirm.removeAttribute('disabled');
      cancel.removeAttribute('disabled');
      confirm.textContent = 'Delete';
    }
  });

  const buttons = el('div', 'buttons');
  buttons.append(cancel, confirm);
  box.append(question, error, buttons);
  return box;
}

function bulletList(lines: string[]): HTMLElement {
  const list = el('ul');
  for (const line of lines) list.append(el('li', undefined, line));
  return list;
}

// ── EDITING ──────────────────────────────────────────────
//
// Every section has an Edit button (and roles, schools and projects an Add button). The form
// replaces that part of the page; Save calls an app-only tool (update_resume_header,
// save_resume_item, delete_resume_item or set_resume_skills), and the page then reloads the
// resume with get_resume so it shows what was really saved. The server checks everything again
// (owner, permission, lengths, dates), so the page only does the easy checks.

/** "2024-03-15" → "2024-03", the value a month box wants. */
function monthValue(date: string | null): string {
  return date ? date.slice(0, 7) : '';
}

/** Splits a text box into lines (bullets) or comma/line separated values (skills, tech). */
function linesOf(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function listOf(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function textBox(value: string | null, placeholder = ''): HTMLInputElement {
  const input = document.createElement('input');
  input.type = 'text';
  input.value = value ?? '';
  input.placeholder = placeholder;
  return input;
}

function monthBox(value: string | null): HTMLInputElement {
  const input = document.createElement('input');
  input.type = 'month';
  input.value = monthValue(value);
  input.placeholder = 'YYYY-MM';
  return input;
}

function textArea(value: string, rows: number, placeholder = ''): HTMLTextAreaElement {
  const area = document.createElement('textarea');
  area.value = value;
  area.rows = rows;
  area.placeholder = placeholder;
  return area;
}

function checkBox(checked: boolean): HTMLInputElement {
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  return input;
}

/** A label above its box. */
function field(labelText: string, control: HTMLElement, wide = false): HTMLElement {
  const wrapper = el('label', wide ? 'field wide' : 'field');
  wrapper.append(el('span', 'small muted', labelText), control);
  return wrapper;
}

/** "Currently here" turns the end date box off, like the builder. */
function currentToggle(end: HTMLInputElement, isCurrent: boolean, text: string): HTMLElement {
  const box = checkBox(isCurrent);
  const sync = () => {
    end.disabled = box.checked;
    if (box.checked) end.value = '';
  };
  box.addEventListener('change', sync);
  sync();
  const wrapper = el('label', 'check');
  wrapper.append(box, text);
  return wrapper;
}

/** Calls one of our tools and returns its parsed result, or throws its error message. */
async function callTool(
  name: string,
  args: Record<string, unknown>
): Promise<{ message?: string }> {
  const result = (await app.callServerTool({ name, arguments: args })) as ToolResult;
  const text = textOf(result);
  if (result.isError) {
    // Input errors start with the SDK's long prefix; the part after it is the useful bit.
    throw new Error(text.replace(/^Input validation error: Invalid arguments for tool \w+: /, ''));
  }
  return text ? (JSON.parse(text) as { message?: string }) : {};
}

interface FormOptions {
  fields: HTMLElement[];
  save: () => Promise<{ message?: string }>;
  /** Shown as a Delete button with its own confirm step. */
  remove?: { label: string; run: () => Promise<{ message?: string }> };
  close: () => void;
  done: (message: string) => Promise<void>;
}

/** The form box: fields, an error line, and Cancel / Save (and Delete) buttons. */
function editForm(options: FormOptions): HTMLElement {
  const form = el('form', 'edit-form');
  const grid = el('div', 'grid');
  grid.append(...options.fields);
  const error = el('p', 'error');

  const cancel = el('button', 'button', 'Cancel');
  cancel.setAttribute('type', 'button');
  cancel.addEventListener('click', options.close);

  const save = el('button', 'button primary', 'Save');
  save.setAttribute('type', 'submit');

  const buttons = el('div', 'buttons');

  /** Turns every button off while a save or delete is running. */
  function busy(on: boolean) {
    for (const button of form.querySelectorAll('button')) {
      if (on) button.setAttribute('disabled', '');
      else button.removeAttribute('disabled');
    }
  }

  async function run(action: () => Promise<{ message?: string }>, button: HTMLElement) {
    const before = button.textContent;
    busy(true);
    button.textContent = 'Saving…';
    error.textContent = '';
    try {
      const result = await action();
      await options.done(result.message ?? 'Saved.');
    } catch (failure) {
      error.textContent = failure instanceof Error ? failure.message : String(failure);
      button.textContent = before;
      busy(false);
    }
  }

  if (options.remove) {
    const { label: removeLabel, run: removeRun } = options.remove;
    const remove = el('button', 'button danger', removeLabel);
    remove.setAttribute('type', 'button');
    remove.addEventListener('click', () => {
      // Second click confirms, so one slip can't delete an entry.
      if (remove.dataset.confirm !== 'yes') {
        remove.dataset.confirm = 'yes';
        remove.textContent = 'Click again to delete';
        remove.className = 'button danger solid';
        return;
      }
      void run(removeRun, remove);
    });
    buttons.append(remove, el('span', 'spacer'));
  }
  buttons.append(cancel, save);

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(options.save, save);
  });

  form.append(grid, error, buttons);
  // Put the cursor in the first box.
  setTimeout(() => form.querySelector<HTMLElement>('input, textarea')?.focus(), 0);
  return form;
}

/** A part of the page with an Edit button; Edit swaps it for its form until Cancel or Save. */
function editable(
  view: HTMLElement[],
  buildForm: (close: () => void) => HTMLElement,
  buttonText = 'Edit'
): HTMLElement {
  const wrapper = el('div', 'editable');
  const show = () => {
    const edit = el('button', 'edit-link', buttonText);
    edit.setAttribute('type', 'button');
    edit.addEventListener('click', () => wrapper.replaceChildren(buildForm(show)));
    const body = el('div', 'editable-body');
    body.append(...view);
    wrapper.replaceChildren(body, edit);
  };
  show();
  return wrapper;
}

/** A section heading with an optional "+ Add" button that opens an empty form below it. */
function sectionWithAdd(
  title: string,
  items: HTMLElement[],
  buildAddForm?: (close: () => void) => HTMLElement
): HTMLElement[] {
  const head = el('div', 'section-head');
  head.append(el('h2', undefined, title));
  const slot = el('div');
  if (buildAddForm) {
    const add = el('button', 'edit-link', '+ Add');
    add.setAttribute('type', 'button');
    const close = () => {
      slot.replaceChildren();
      add.removeAttribute('hidden');
    };
    add.addEventListener('click', () => {
      add.setAttribute('hidden', '');
      slot.replaceChildren(buildAddForm(close));
    });
    head.append(add);
  }
  const empty =
    items.length === 0 ? [el('p', 'small muted', `No ${title.toLowerCase()} yet.`)] : [];
  return [head, ...items, ...empty, slot];
}

// SCREEN 2: one resume, fetched by calling get_resume through the host. `notice` is shown at the
// top, e.g. "Saved…" after an edit.
async function showResume(resumeId: string, resumes: ResumeItem[], notice?: string) {
  if (!notice) showMessage('Loading resume…');

  let resume: Resume;
  try {
    const result = (await app.callServerTool({
      name: 'get_resume',
      arguments: { resumeId },
    })) as ToolResult;
    if (result.isError) {
      showMessage(textOf(result) || 'Could not load that resume.');
      return;
    }
    resume = JSON.parse(textOf(result)) as Resume;
  } catch (error) {
    showMessage(`Could not load that resume: ${error instanceof Error ? error.message : error}`);
    return;
  }

  /** After a save: tell the AI what changed, then reload so the page shows what was saved. */
  const done = async (message: string) => {
    await tellModel(`The user edited a resume in the Follio app. ${message}`);
    await showResume(resume.resumeId, resumes, message);
  };
  const ref = { resumeId: resume.resumeId };

  // HEADER: name, headline, location.
  const headerView = [
    el('h1', undefined, resume.name || resume.title),
    ...[el('p', 'headline', resume.headline), el('p', 'muted', resume.location)].filter(
      (node) => node.textContent
    ),
  ];
  const header = editable(headerView, (close) => {
    const first = textBox(resume.firstName);
    const middle = textBox(resume.middleName);
    const last = textBox(resume.lastName);
    const headline = textBox(resume.headline, 'e.g. Software Engineer');
    const location = textBox(resume.location, 'e.g. San Francisco, CA');
    return editForm({
      fields: [
        field('First name', first),
        field('Middle name', middle),
        field('Last name', last),
        field('Location', location),
        field('Headline', headline, true),
      ],
      save: () =>
        callTool('update_resume_header', {
          ...ref,
          firstName: first.value,
          middleName: middle.value,
          lastName: last.value,
          headline: headline.value,
          location: location.value,
        }),
      close,
      done,
    });
  });

  // SUMMARY
  const summaryView = [
    resume.summary ? el('p', undefined, resume.summary) : el('p', 'small muted', 'No summary yet.'),
  ];
  const summary = editable(summaryView, (close) => {
    const text = textArea(resume.summary ?? '', 5);
    return editForm({
      fields: [field('Summary', text, true)],
      save: () => callTool('update_resume_header', { ...ref, summary: text.value }),
      close,
      done,
    });
  });

  // EXPERIENCE: one form for both editing (with the entry) and adding (without).
  const experienceForm = (job: Resume['experiences'][number] | null) => (close: () => void) => {
    const company = textBox(job?.company ?? '');
    const role = textBox(job?.role ?? '');
    const location = textBox(job?.location ?? '');
    const start = monthBox(job?.startDate ?? null);
    const end = monthBox(job?.endDate ?? null);
    const current = currentToggle(end, job?.isCurrent ?? false, 'I work here now');
    const bullets = textArea((job?.bullets ?? []).join('\n'), 5, 'One bullet per line');
    const isCurrent = () => (current.querySelector('input') as HTMLInputElement).checked;
    return editForm({
      fields: [
        field('Role', role),
        field('Company', company),
        field('Start', start),
        field('End', end),
        current,
        field('Location', location),
        field('Bullets (one per line)', bullets, true),
      ],
      save: () =>
        callTool('save_resume_item', {
          ...ref,
          section: 'experience',
          ...(job ? { itemId: job.id } : {}),
          item: {
            company: company.value,
            role: role.value,
            location: location.value,
            startDate: start.value,
            endDate: isCurrent() ? '' : end.value,
            isCurrent: isCurrent(),
            bullets: linesOf(bullets.value),
          },
        }),
      remove: job
        ? {
            label: 'Delete role',
            run: () =>
              callTool('delete_resume_item', { ...ref, section: 'experience', itemId: job.id }),
          }
        : undefined,
      close,
      done,
    });
  };

  const experiences = resume.experiences.map((job) =>
    editable(
      [
        el('strong', undefined, `${job.role} · ${job.company}`),
        el(
          'p',
          'small muted',
          [dateRange(job.startDate, job.endDate, job.isCurrent), job.location]
            .filter(Boolean)
            .join(' · ')
        ),
        bulletList(job.bullets),
      ],
      experienceForm(job)
    )
  );

  // EDUCATION
  const educationForm = (school: Resume['education'][number] | null) => (close: () => void) => {
    const institution = textBox(school?.institution ?? '');
    const degree = textBox(school?.degree ?? '', 'e.g. B.S.');
    const fieldOfStudy = textBox(school?.fieldOfStudy ?? '', 'e.g. Computer Science');
    const start = monthBox(school?.startDate ?? null);
    const end = monthBox(school?.endDate ?? null);
    const current = currentToggle(end, school?.isCurrent ?? false, 'I study here now');
    const isCurrent = () => (current.querySelector('input') as HTMLInputElement).checked;
    return editForm({
      fields: [
        field('School', institution, true),
        field('Degree', degree),
        field('Field of study', fieldOfStudy),
        field('Start', start),
        field('End', end),
        current,
      ],
      save: () =>
        callTool('save_resume_item', {
          ...ref,
          section: 'education',
          ...(school ? { itemId: school.id } : {}),
          item: {
            institution: institution.value,
            degree: degree.value,
            fieldOfStudy: fieldOfStudy.value,
            startDate: start.value,
            endDate: isCurrent() ? '' : end.value,
            isCurrent: isCurrent(),
          },
        }),
      remove: school
        ? {
            label: 'Delete school',
            run: () =>
              callTool('delete_resume_item', { ...ref, section: 'education', itemId: school.id }),
          }
        : undefined,
      close,
      done,
    });
  };

  const education = resume.education.map((school) =>
    editable(
      [
        el('strong', undefined, school.institution),
        el(
          'p',
          'small muted',
          [
            [school.degree, school.fieldOfStudy].filter(Boolean).join(', '),
            dateRange(school.startDate, school.endDate, school.isCurrent),
          ]
            .filter(Boolean)
            .join(' · ')
        ),
      ],
      educationForm(school)
    )
  );

  // PROJECTS
  const projectForm = (project: Resume['projects'][number] | null) => (close: () => void) => {
    const title = textBox(project?.title ?? '');
    const url = textBox(project?.url ?? '', 'e.g. github.com/you/project');
    const techStack = textBox((project?.techStack ?? []).join(', '), 'e.g. React, Python');
    const description = textArea(project?.description ?? '', 3);
    const highlights = textArea((project?.highlights ?? []).join('\n'), 3, 'One per line');
    return editForm({
      fields: [
        field('Name', title),
        field('Link', url),
        field('Technologies (comma separated)', techStack, true),
        field('Description', description, true),
        field('Highlights (one per line)', highlights, true),
      ],
      save: () =>
        callTool('save_resume_item', {
          ...ref,
          section: 'project',
          ...(project ? { itemId: project.id } : {}),
          item: {
            title: title.value,
            url: url.value,
            techStack: listOf(techStack.value),
            description: description.value,
            highlights: linesOf(highlights.value),
          },
        }),
      remove: project
        ? {
            label: 'Delete project',
            run: () =>
              callTool('delete_resume_item', { ...ref, section: 'project', itemId: project.id }),
          }
        : undefined,
      close,
      done,
    });
  };

  const projects = resume.projects.map((project) => {
    const view: HTMLElement[] = [el('strong', undefined, project.title)];
    if (project.techStack.length > 0) {
      view.push(el('p', 'small muted', project.techStack.join(' · ')));
    }
    if (project.description) view.push(el('p', undefined, project.description));
    if (project.highlights.length > 0) view.push(bulletList(project.highlights));
    return editable(view, projectForm(project));
  });

  // SKILLS: edited as one list.
  const chips = el('div', 'chips');
  for (const skill of resume.skills) chips.append(el('span', 'chip', skill));
  const skills = editable(
    [resume.skills.length > 0 ? chips : el('p', 'small muted', 'No skills yet.')],
    (close) => {
      const text = textArea(resume.skills.join(', '), 3, 'e.g. Python, React, SQL');
      return editForm({
        fields: [field('Skills (comma separated)', text, true)],
        save: () => callTool('set_resume_skills', { ...ref, skills: listOf(text.value) }),
        close,
        done,
      });
    }
  );

  const back = el('button', 'link', '← All resumes');
  back.setAttribute('type', 'button');
  back.addEventListener('click', () => showList(resumes));

  const top = el('div', 'detail-top');
  const actions = el('div', 'actions');
  actions.append(downloadButton(resume), openButton(resume, resumes));
  top.append(back, actions);

  root.replaceChildren(
    top,
    ...(notice ? [el('p', 'notice', notice)] : []),
    el('p', 'small muted', resume.title),
    header,
    el('h2', undefined, 'Summary'),
    summary,
    ...sectionWithAdd('Experience', experiences, experienceForm(null)),
    ...sectionWithAdd('Education', education, educationForm(null)),
    ...sectionWithAdd('Projects', projects, projectForm(null)),
    el('h2', undefined, 'Skills'),
    skills,
    deleteButton(resume)
  );
}

/** Match the host's light or dark theme, colors and fonts (claude.ai sends these). */
function applyHostLook(context: McpUiHostContext | undefined) {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
  if (context?.styles?.css?.fonts) applyHostFonts(context.styles.css.fonts);
}

// When the AI calls list_resumes, the host sends its result here.
app.addEventListener('toolresult', (result) => {
  if (result.isError) {
    showMessage(textOf(result) || 'Could not load your resumes.');
    return;
  }
  try {
    const { resumes } = JSON.parse(textOf(result)) as { resumes: ResumeItem[] };
    showList(resumes);
  } catch {
    showMessage('Could not read the resume list.');
  }
});

app.addEventListener('hostcontextchanged', (context) => applyHostLook(context));

// Connect last, so the listeners above are ready before the host sends anything.
app
  .connect()
  .then(() => applyHostLook(app.getHostContext()))
  .catch((error: unknown) => showMessage(`Could not connect to the host: ${error}`));
