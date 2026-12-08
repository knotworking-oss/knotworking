# Plan: recruitment

Item 18 of [modular industries](modular-industries.md). A `recruitment` module for hiring: openings
with their own pipeline of stages, candidates shared across openings, applications that move
through the pipeline, interviews with blind structured feedback, offers, and a hire that creates the
People record. Candidate data is personal data, so the module is restricted by default and record
access follows each opening's hiring team.

## Decisions

1. **Hard dependency on People, soft on Calendar.** A hire creates a People staff record, so the
   module can't work without `people`. Interviews can link a workspace meeting when `calendar` is
   active and readable (`enhancedBy: ["calendar"]`); without it the link is refused
   (`404 module_inactive` / `403 module_forbidden`) and hidden (`hideUnreadableLinks`).
2. **Opt-in and restricted.** `defaultAccess: "none"`, `defaultActive: false`, like HSE incidents and
   the private HR modules: an admin must switch it on and grant it.
3. **Who sees candidate data.** Openings (title, team, location, status, stages, counts) are visible
   to every `read` member: they are a job board. Candidate personal data (name, email, phone, source,
   CV and other files, applications, interviews, feedback, offers) is visible only to:
   - `manage` members: every candidate (recruiters, HR); and
   - `write` members **on the opening's hiring team** (its hiring manager or a named team member):
     the candidates who applied to that opening.
     A `read` member on a hiring team still sees no candidate data. A record outside the caller's
     scope answers `404`, so its existence isn't revealed.
4. **Who does what.** `manage` keeps the settings (default stage template, retention), creates and
   edits openings and their stages, makes offers and hires. Hiring team `write` members add
   candidates and applications to their openings, edit those candidates, move cards between stages,
   reject, withdraw and reopen applications, and schedule interviews. Interviewers must be hiring
   team members with `write` (assigning anyone else is refused), so the people who give feedback can
   already see the candidate.
5. **Stages are copied.** The workspace keeps a default stage template (`recruitment_settings`). A
   new opening copies it into its own `recruitment_opening_stages`, so later template edits never
   rewrite an existing pipeline. Managers can rename, add, remove (only while empty) and reorder an
   opening's stages. Each pipeline ends with exactly one `hired` stage; a card can't be dragged into
   it, only the hire action puts it there. Rejection and withdrawal are application statuses, not
   stages, so the card remembers where it stopped.
6. **Stage history is an append-only event list** (`recruitment_application_events`): created, moved,
   rejected (with reason), withdrawn, reopened, offer changes, interview scheduled, hired.
7. **Blind feedback.** Scheduling an interview creates one feedback row per interviewer. Each submits
   a rating (1-5), a recommendation and notes once; submitted feedback is final. An interviewer who
   hasn't submitted sees no one else's feedback for that interview; others with access see submitted
   feedback. Submitting is always a person (`forbidTokens`, an attestation).
8. **Offers** hold a salary (numeric, with a period: year, month, week or hour; the workspace has one
   currency), a start date, notes and a status (`draft`, `made`, `accepted`, `declined`,
   `withdrawn`). One live offer per application.
9. **Hire** (manage, plus People `write`) creates a People staff record with only the candidate's
   first and last name, the opening's title as job title and its department, and the offer's start
   date. No email, phone, source, CV or salary is copied: People holds no sensitive HR data. The
   application becomes `hired`, moves to the hired stage and links the staff record; when the hires
   reach the headcount the opening becomes `filled`. It is a toggleable token action
   (`recruitment.hire`), off by default.
10. **Retention.** `recruitment_settings.rejected_retention_months` (null = keep). The notification
    sweep anonymises candidates with no active or hired application whose last application closed
    (or, with none, who were added) more than N months ago: name becomes "Anonymised candidate", email, phone, source and
    notes are cleared, free text in their applications, events, interviews, feedback and offers is
    cleared, files are deleted. Ratings, stages and dates stay for pipeline statistics. Hired
    candidates are never anonymised by the sweep. A manager can also anonymise a candidate at once
    (person only).
11. **Sync, search and notifications carry no personal data to the wrong people.**
    - The sync log carries openings (`recruitment_opening`, no candidate data) and the settings for
      every reader, and `recruitment_application` (ids, opening, stage, status, revision only) for
      `manage` members and the opening's hiring team with `write`, stamped with the team at write
      time. Candidates, interviews, feedback and offers are not in the sync log; changes to them
      advance the application entry so open boards refresh. Candidate files don't produce
      `attachment` sync entries (a file name can name a person); they advance the candidate
      instead, which only managers receive.
    - Search returns openings to readers and candidates to those who may see them (manage, or
      write and on a hiring team of one of their openings).
    - Notifications (new application, interview assigned, feedback due) name the opening, never the
      candidate, and are hidden from anyone who loses the module.
12. **Multi-site ready, not scoped.** Following [multi-site](multi-site.md), the opening is the anchor
    (class Optional: one facility or the group), and applications, interviews, feedback and offers
    are Derived from it. Candidates are Never scoped (shared across openings); their visibility
    already follows applications. Every query that decides access joins through the opening, and the
    application's sync entry carries its `openingId`, so phase 5 only adds `facility_id` to
    `recruitment_openings` and a filter in the same places. No facility column is built now.

## Data

- `recruitment_settings`: workspace (unique), `stage_template` (jsonb list of `{ name, kind }`),
  `rejected_retention_months`, revision.
- `recruitment_openings`: title, department, location, employment type (`full_time`, `part_time`,
  `fixed_term`, `temporary`, `contractor`, `apprenticeship`, `internship`), hiring manager,
  `hiring_team_ids`, headcount, status (`draft`, `open`, `on_hold`, `filled`, `closed`), description,
  opened/closed dates, revision.
- `recruitment_opening_stages`: opening, name, kind (`active` or `hired`), position.
- `recruitment_candidates`: first and last name, email, phone, source, notes, `anonymised_at`,
  revision.
- `recruitment_applications`: candidate, opening (unique pair among live rows), stage, status
  (`active`, `rejected`, `withdrawn`, `hired`), rejection reason and note, closed at, staff record,
  revision.
- `recruitment_application_events`: the stage history.
- `recruitment_interviews`: application, opening (denormalised for access), title, start and end,
  location, optional meeting, status (`scheduled`, `completed`, `cancelled`).
- `recruitment_interview_feedback`: interview, interviewer, rating, recommendation, notes,
  submitted at.
- `recruitment_offers`: application, salary, salary period, start date, notes, status, revision.

## Delivery

One branch (`feat/recruitment`): core schemas, module definition, notifications, token actions,
attachment target, migration, services, routes, sync/search/attachment/notification filtering,
sweep (feedback due, retention), tests; web pages (openings, pipeline board with drag between
stages, candidates, a candidate, an application, my interviews, settings), sidebar area and
`/design` showcase; MCP tools; docs (`docs/recruitment.md`, `modules.md`, `data-model.md`,
`notifications.md`, `mcp.md`, README) and demo data.

## Not in the first release

A public careers page or application form, email to candidates, scorecards per stage, interview
kits, offer approval chains and letters, duplicate-candidate merging, agency submissions, and
facility scope.
