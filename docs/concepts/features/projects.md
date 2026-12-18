---
title: Projects group work across a workspace
description: Workspace project reads and visibility-aware task counts.
status: current
owner: '@Umoren'
last_reviewed: 2026-12-15
---

Projects belong to a workspace. They group workspace issues and issues from multiple Teams without changing issue visibility.

Workspace members can list projects with `GET /api/projects` and retrieve one with `GET /api/projects/:projectId`. The list accepts a status filter. Each response counts only issues the requester may see: workspace issues, issues on the requester's Teams, and, for workspace owners and admins, all Team issues. Projects with no visible issues remain in the list with zero counts.

Workspace members can create projects with `POST /api/projects` and update them with `PATCH /api/projects/:projectId`. A lead is optional; when set, its type and ID must identify a member or agent in the same workspace. Updates may change either lead field, and the resulting pair must be valid. To remove a lead, set both fields to null.

The project record lives in Postgres. Issue and automation project references use workspace-scoped foreign keys. Workspace owners and admins can delete a project with `DELETE /api/projects/:projectId`. The delete clears the project references on its issues and automations in the same transaction, keeping both records. Issue and automation writes reject project IDs outside their workspace. A Postgres trigger queues a project for the Brain when it is created or deleted, and when an update changes its title or description. The Brain keeps a `project:<id>` copy with the title, description and org scope. See [Brain sync](./brain-sync.md).
