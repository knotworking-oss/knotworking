# Recruitment

Recruitment covers hiring from opening to first day. Each opening has its own pipeline of stages.
Candidates are shared across openings, and their applications move through the pipeline. Interviews
collect blind, structured feedback. Offers hold the salary and start date, and hiring creates the
person's People record. Candidate data is personal data, so only recruitment managers and each
opening's hiring team can see it.

To use it, enable `recruitment` in `KNOTWORKING_MODULES` and in the workspace's module selection.
It's off by default and needs `people`. It works better with `calendar`, which lets an interview
link a workspace meeting. Access starts at **none** for everyone but owners and admins, so grant it
under **Settings → Members → Module access**. Apply the database migrations before you run the new
API.

## Who sees what

| Access                      | Sees                                                                                        | Does                                                                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `read`                      | Openings: title, team, location, type, status, description, stages and how many are in each | Nothing else. Being on a hiring team with only `read` shows no candidate data                                                         |
| `write`, on the hiring team | That opening's candidates, applications, interviews, feedback (blind) and offers            | Adds candidates, edits them, moves cards, rejects, withdraws and reopens applications, schedules interviews, gives their own feedback |
| `write`, not on a team      | Openings only                                                                               | Nothing on candidates                                                                                                                 |
| `manage`                    | Every candidate and application                                                             | Also the settings, openings and their stages, offers, hiring and anonymising                                                          |

An opening's hiring team is its hiring manager plus the members named on it. A candidate is visible
to anyone who can see one of their applications. A record outside the caller's scope answers
`404`, so its existence isn't revealed. Attachments on a candidate (CVs, certificates, photos)
follow the same rule, including signed links.

## In the app

The **Recruitment** area (People group) has these pages:

- **Openings** (`/<workspace>/recruitment`): live, draft, filled, closed or all openings, with
  counts. **Openings I hire for** narrows the list to the viewer's own openings. Managers create
  openings here.
- **An opening** (`/recruitment/openings/<id>`): the role's details. The hiring team and managers
  see the **pipeline board**, with one column per stage and a card per application. Drag a card to
  another stage, or use the card's stage menu. The final **Hired** column only takes cards through
  **Hire**. **Show rejected and withdrawn** adds the closed cards, dimmed, in the stage where they
  stopped. Everyone else sees the stages with counts. Managers can edit the opening and its stages.
- **Candidates** (`/recruitment/candidates`, `write`): the candidates the viewer may see, with
  search. A candidate's page shows their contact details, their applications and their files.
  **Edit** is for the hiring team and **Anonymise** for managers.
- **An application** (`/recruitment/applications/<id>`): the stage, actions, interviews with
  feedback, offers and the history.
- **My interviews** (`/recruitment/interviews`, `write`): the viewer's interviews that still owe
  feedback, then upcoming interviews.
- **Settings** (`/recruitment/settings`): the default pipeline and candidate retention. Managers
  edit them, and everyone else can read them.

## Openings and stages

An opening has a title, a team or department, a location, an employment type (`full_time`,
`part_time`, `fixed_term`, `temporary`, `contractor`, `apprenticeship`, `internship`), a hiring
manager, a hiring team, a headcount, a status (`draft`, `open`, `on_hold`, `filled`, `closed`) and a
description. Applications can be added while it's draft, open or on hold. A filled or closed
opening refuses new applications and reopened ones (`409 opening_not_open`).

The workspace keeps a default stage template, which starts as Applied, Screening, Interview, Offer
and Hired. A new opening **copies** the template, so editing the template later never changes an
existing pipeline. Managers can rename, add, reorder and remove an opening's stages. A stage that
still holds applications can't be removed (`409 stage_in_use`). Every pipeline ends with exactly
one `hired` stage.

## Candidates and applications

A candidate has a first and last name, an email, a phone, a source (job board, referral, agency and
so on) and notes. The CV and other documents are attachments on the candidate
(`recruitment_candidate`: documents, certificates and photos). One candidate can apply to several
openings. Adding a candidate whose email matches one the viewer can already see is refused with
`409 candidate_exists`, and `details.candidateId` names the existing candidate so they can be
added to the opening instead.

An application links a candidate to one opening (only once per opening), with a current stage and
a status:

- `active`: in the pipeline. **Move** changes the stage (any active stage, forwards or back).
- `rejected`: with a reason (`not_qualified`, `experience`, `better_candidate`, `salary`,
  `location`, `availability`, `no_show`, `failed_checks`, `position_filled`, `other`) and an
  optional note.
- `withdrawn`: the candidate stepped back.
- `hired`: reached only through **Hire**.

Rejected and withdrawn applications keep their stage and can be **reopened** unless the opening is
filled or closed. Rejecting or withdrawing also withdraws a live offer. Every change is written to the
application's history: created, moved, rejected, withdrawn, reopened, interview and offer changes,
and hired. Every write takes the `expectedRevision` the caller read. A stale one answers
`409 recruitment_changed`.

## Interviews and feedback

An interview has a title, a start and end, a location, interviewers and, with Calendar on, an
optional link to an existing workspace meeting. Interviewers must be on the opening's hiring team
with `write`, or be managers (`400 not_on_hiring_team`), so whoever gives feedback can already see
the candidate. An interview can be marked completed or cancelled.

Feedback is **blind and final**. Each interviewer submits a rating from 1 to 5, a recommendation
(strong no, no, yes, strong yes) and notes once. Until they have submitted, they see only whether
the others have, not what they said. This holds across the application: while an interviewer still
owes feedback on any of its interviews that isn't cancelled, they see no one else's ratings on any
of them, so an earlier round can't colour a later one. People who aren't interviewers on it see all submitted
feedback. Submitting is always a person, never an API token. Submitting twice is refused
(`409 feedback_submitted`).

## Offers and hiring

An offer holds a salary (a decimal amount, per year, month, week or hour), a start date, notes and
a status: `draft`, `made`, `accepted`, `declined` or `withdrawn`. An application has at most one live
(draft, made or accepted) offer (`409 offer_exists`). Offers are for managers.

**Hire** (manage, plus People `write`) is refused while the application's offer is still a draft
or made but not accepted (`409 offer_not_accepted`). Hiring without an offer is allowed. It creates a People record with only the candidate's first and last
name, the opening's title as job title, its department and the start date (from the request or the
accepted offer). It copies no email, phone, source, files or salary. The application becomes `hired`
in the hired stage and links the People record. Once the hires reach the opening's headcount, the
opening becomes `filled`.

## Retention and erasure

**Anonymise rejected candidates after N months** (Settings, 1 to 120, empty to keep them) is applied
by [privacy maintenance](self-hosting.md#privacy-maintenance), a worker of its own in every API
process (hourly by default, `PRIVACY_MAINTENANCE_INTERVAL_SECONDS`). It runs whether or not
Recruitment is on, in the installation or the workspace, and whether or not the notification sweep
is: candidates kept while the module was on still expire after it is switched off. Each workspace
is worked in batches of 100 candidates until nothing is due (at most 50 batches a pass; the next
pass continues). Months are calendar months, so 31 March less one month is 28 or 29 February. It
covers candidates with no active or hired application whose
last application closed more than N months ago, and candidates with no applications who were added
that long ago. Anonymising does the following:

- The name becomes "Anonymised candidate", and the email, phone, source and notes are cleared.
- The notes in their history, interview feedback and offers are cleared, and their interviews'
  titles and locations are reset (free text that could name them).
- Files become inaccessible. The same transaction clears their filenames, uploader, file details
  and candidate links, including earlier versions and previously removed files. A blank record
  reserves each attachment ID so it cannot be reused.
- Storage deletion is queued in that transaction. Until it succeeds the queue keeps the object key,
  workspace and candidate IDs and retry times. The confirmation reports pending deletion when
  necessary. Repeating `POST /recruitment/candidates/:id/anonymise` retries failed files without
  changing the candidate revision. Its `fileCleanup` value is `pending` or `complete`. Completion
  covers the configured live store only. See [file cleanup](self-hosting.md#attachment-cleanup)
  for previous installations, backups, retention holds and S3 versions.

Ratings, stages, statuses and dates stay, so pipeline numbers still add up. A manager can also
**Anonymise** a candidate at once, for example after an erasure request. That is person-only, and
it's refused while an application is active (`409 application_in_progress`), so reject or withdraw
first. An anonymised candidate can't be edited, given files or reopened
(`409 candidate_anonymised`). Hired candidates are never anonymised by the sweep: their People
record is the employment record.

## Notifications

- **New application** (`recruitment_application_received`): to the opening's hiring team members
  with `write`, except whoever added it.
- **Interview assigned** (`recruitment_interview_assigned`): to each interviewer, except whoever
  scheduled it.
- **Feedback due** (`recruitment_feedback_due`): from the sweep, to interviewers who haven't
  submitted feedback for an interview that has ended.

Notifications name the opening, never the candidate. Give interviews neutral titles for the same
reason. See [Notifications](notifications.md).

## Sync, search, API tokens and the assistant

- The sync log carries openings (no candidate data) and the settings to every reader.
  `recruitment_application` entries (ids, opening, stage, status and revision only) go to managers
  and to the opening's hiring team with `write`. `recruitment_candidate` entries (id and revision)
  go to managers only. Interviews, feedback and offers aren't synced: a change to one advances its
  application, so open boards refresh. Files on a candidate don't produce `attachment` entries,
  because a file name can name a person.
- Search returns openings to readers, and candidates to managers and to hiring-team writers for
  their openings. Anonymised candidates are never returned.
- API tokens can read and do the hiring-team work. Creating and editing openings and their stages is
  the token action `recruitment.manage_openings`, and hiring is `recruitment.hire`. Both are off
  until an owner or admin allows them under **Settings → API access**. Submitting feedback, changing
  the settings and anonymising are person-only.
- Dashboard analyses can't cite recruitment routes, so candidate data is never frozen into a
  snapshot other members can read.
- MCP tools are listed in [MCP](mcp.md).

## Multi-site

Recruitment is ready for [multi-site](plans/multi-site.md) without being scoped yet. The opening is
the anchor (it will belong to one facility or the group). Applications, interviews, feedback and
offers are derived from it, and candidates are never scoped. Every access check goes through the
opening, so facility scope will add one column and one filter in the same places.

## Not built

A public careers page or application form, email to candidates, scorecards per stage, interview
kits, offer approval chains and letters, merging duplicate candidates, agency portals and facility
scope.
