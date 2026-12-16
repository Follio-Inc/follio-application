# MCP tools to add

- **Delete resume content:** clear the summary or headline, or delete an experience, education entry, project or skill. Done in the MCP App's Edit forms; Claude itself still can't delete content.
- [DONE]**Rename a resume:** change the title of an existing resume.
- [DONE] Delete a resume
- **Resume style picker (MCP App):** choose one of the 5 templates (Classic, Lumen, Sleek, Studio, Atelier) for a resume. Only worth building with previews: a sample picture of each style for choosing, plus a "Preview" button that screenshots the user's real resume in its style (reuse the headless Chrome from `services/document-pdf.service.ts`), because the app's detail view doesn't use the template.
- [DONE] **Edit resume sections in the MCP App:** Edit, Add and Delete for the header, summary, experience, education, projects and skills. Save calls app-only tools (`update_resume_header`, `save_resume_item`, `delete_resume_item`, `set_resume_skills`) that claude.ai hides from the model.
- [DONE] **Download a resume:** `download_resume` gives a signed 10-minute PDF link, and the MCP App has a Download PDF button.
- [DONE] **Import/parse a resume:** the assistant reads the file the user shares, and `import_resume` saves what it found as a new, private resume in one transaction.
- [DONE] **Import from GitHub:** `get_github_repos` lists public repos, `get_github_readme` reads a picked repo's README, then `propose_project` + `apply_draft` add it with approval.
