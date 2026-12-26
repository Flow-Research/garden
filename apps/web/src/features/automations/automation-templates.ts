import {
  BarChart3,
  Bug,
  FileSearch,
  GitPullRequest,
  Newspaper,
  Shield,
  Zap,
} from 'lucide-react'
import {
  BUILTIN_AUTOMATION_TEMPLATES,
  type AutomationTemplateDefinition,
} from '@garden/core/automations/templates'
import type { TriggerFrequency } from './trigger-config'

export type AutomationTemplate = {
  title: string
  prompt: string
  summary: string
  icon: typeof Zap
  frequency: TriggerFrequency
  time: string
  category?: string
  tags?: string[]
  systemPrompt?: string
  executionConfig?: AutomationTemplateDefinition['executionConfig']
  outputConfig?: AutomationTemplateDefinition['outputConfig']
  templateSource?: string
}

const TEMPLATE_ICONS: Record<string, typeof Zap> = {
  'qa-sweep': Shield,
}

const registryTemplates: AutomationTemplate[] =
  BUILTIN_AUTOMATION_TEMPLATES.map((template) => ({
    title: template.title,
    summary: template.summary,
    prompt: template.prompt,
    systemPrompt: template.systemPrompt,
    icon: TEMPLATE_ICONS[template.id] ?? Zap,
    frequency: 'weekly',
    time: '09:00',
    category: template.category,
    tags: template.tags,
    templateSource: template.templateSource,
    executionConfig: template.executionConfig,
    outputConfig: template.outputConfig,
  }))

export const TEMPLATES: AutomationTemplate[] = [
  ...registryTemplates,
  {
    title: 'Daily news digest',
    summary: "Search and summarize today's news for the team",
    prompt: `1. Search the web for news and announcements published today only (strictly today's date)
2. Filter for topics relevant to our team and industry
3. For each item, write a short summary including: title, source, key takeaways
4. Compile everything into a single digest post
5. Return the digest as the automation run report, including any recommended recipients`,
    icon: Newspaper,
    frequency: 'daily',
    time: '09:00',
  },
  {
    title: 'PR review reminder',
    summary: 'Flag stale pull requests that need review',
    prompt: `1. List all open pull requests in the repository
2. Identify PRs that have been open for more than 24 hours without a review
3. For each stale PR, note the author, age, and a one-line summary of the change
4. Return a stale PR report with links and recommended reviewers
5. Include a concise team-facing reminder in the run output`,
    icon: GitPullRequest,
    frequency: 'weekdays',
    time: '10:00',
  },
  {
    title: 'Bug triage',
    summary: 'Assess and prioritize new bug reports',
    prompt: `1. List all issues with status "todo" that have not been prioritized
2. For each issue, read the description and any attached logs or screenshots
3. Assess severity (critical / high / medium / low) based on user impact and scope
4. Set the priority field on the issue accordingly
5. Return a triage report explaining each assessment and suggested next steps`,
    icon: Bug,
    frequency: 'weekdays',
    time: '09:00',
  },
  {
    title: 'Weekly progress report',
    summary: 'Compile a weekly summary of team progress',
    prompt: `1. Gather all issues completed (status "done") in the past 7 days
2. Gather all issues currently in progress
3. Identify any blocked issues and their blockers
4. Calculate key metrics: issues closed, issues opened, net change
5. Write a structured weekly report with sections: Completed, In Progress, Blocked, Metrics
6. Return the report as the automation run output`,
    icon: BarChart3,
    frequency: 'weekly',
    time: '17:00',
  },
  {
    title: 'Dependency audit',
    summary: 'Scan for security vulnerabilities and outdated packages',
    prompt: `1. Run dependency audit tools on the project (npm audit, go vuln check, etc.)
2. Identify any packages with known security vulnerabilities
3. List outdated packages that are more than 2 major versions behind
4. For each finding, note the severity, affected package, and recommended fix
5. Return a summary report with actionable items`,
    icon: Shield,
    frequency: 'weekly',
    time: '08:00',
  },
  {
    title: 'Documentation check',
    summary: 'Review recent changes for documentation gaps',
    prompt: `1. List all code changes merged in the past 7 days (via git log)
2. For each significant change, check if related documentation was updated
3. Identify any new APIs, config options, or features missing documentation
4. Create a list of documentation gaps with file paths and suggested content
5. Return the findings as the automation run output`,
    icon: FileSearch,
    frequency: 'weekly',
    time: '14:00',
  },
]
