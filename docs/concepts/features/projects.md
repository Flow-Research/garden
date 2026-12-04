---
title: Projects group work across a workspace
description: Workspace project reads and visibility-aware task counts.
status: current
owner: '@Umoren'
last_reviewed: 2026-12-04
---

Projects belong to a workspace. They group workspace issues and issues from multiple Teams without changing issue visibility.

Workspace members can list projects with `GET /api/projects` and retrieve one with `GET /api/projects/:projectId`. The list accepts a status filter. Each response counts only issues the requester may see: workspace issues, issues on the requester's Teams, and, for workspace owners and admins, all Team issues. Projects with no visible issues remain in the list with zero counts.

The project record lives in Postgres. Issue and automation project references use workspace-scoped foreign keys. Creating, editing and deleting projects, and synchronizing projects to Brain, are separate work.
