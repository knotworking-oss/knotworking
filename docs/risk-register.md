# Risk register

Enable `risk` in `KNOTWORKING_MODULES` and in the workspace's module settings. The register
tracks enterprise risks independently of the assessments in HSE, HACCP and Quality.

| Access | What members can do                                                                                |
| ------ | -------------------------------------------------------------------------------------------------- |
| Read   | View the register, heat map, controls, treatment actions, reviews, activity and files              |
| Write  | Create and edit risks, record reviews, manage controls, treatment and references, and attach files |
| Manage | Configure the workspace scoring matrix and manage attachments                                      |

The module is off by default and members need a grant. Owners and admins have manage access
when the module is active.

## Scoring and reviews

Enter a title, category, workspace member as owner, description, cause and consequence. Set a
status of Open, Treating, Accepted or Closed. Rate likelihood and impact from 1 to 5 for the
inherent risk and again for the residual risk after controls. Each score is likelihood × impact.
The default bands are Low (1–4), Moderate (5–9), High (10–15) and Critical (16–25).
**Matrix settings** lets managers change the five labels for each axis and the inclusive upper
limits, labels and colours of the bands. The final upper limit is 25.

Use the register filters for title or text, category, owner, status and review state. Select a
cell in the residual heat map to see the matching open, treating and accepted risks. Closed risks
remain available in the register and history.

Set a review cadence in whole calendar days and optionally choose the first review date. The
workspace time zone determines the review day. Recording a review updates the current scores,
saves an immutable copy of both assessments with the reviewer and notes, and advances the next
review by the cadence. Matrix changes update current assessments immediately. Past reviews
preserve the axis labels, band names and colours recorded at the time. Reopen a closed risk to
record another review.

The notification sweep alerts the risk owner if they can read the register, or the module
managers otherwise. It sends one Inbox entry per recipient and review date, marked due on the
review date or overdue when the sweep first sees it after that date. The standard sweep look-back
applies. Older reviews still appear in the Overdue filter.

## Controls, treatment and evidence

Controls have a description, member owner, a preventive, detective or corrective type, and an
effectiveness assessment. Treatment actions have their own completion state. Where Tasks is
active, a member with Tasks read access can link an existing task. A member with Tasks write
access can create a task from an action and link it in the same operation. The linked task's
completion appears alongside the action.

With Management review or HSE enabled and readable, link a governance objective or HSE register
from the risk detail. A link's ID is part of the risk, but the related record is only returned
to someone who can read its module. Attach supporting documents or photos using the normal
attachment rules. Closing a risk locks its existing attachments.

## API and MCP

The workspace API exposes the register at `/risk/risks`, the current matrix at `/risk/matrix`,
and the aggregate at `/risk/heat-map`. Under `/risk/risks/:id`, use `/controls`, `/actions`,
`/references`, `/reviews` and `/activity`. Risk edits and reviews require the risk's current
`revision`. A review also needs the detail response’s `matrixRevision`. Matrix edits require the
current matrix revision, or `null` before initial setup.
Reviews can be added and listed. Activity, reviews and register lists support `limit` and
`offset` and return `nextOffset` where there are more records.

Write-scoped tokens with the member's required grants can write risks, controls, actions and
references. `risk.manage_matrix` and `risk.create_task` must be enabled in **Settings → API access**
for tokens to configure the matrix or create new treatment tasks. Review records require a
signed-in person. Risk sync events carry only the entity ID so open pages can refresh.

MCP offers the `risks` resource, the residual heat map and review history, and tools to create
or update a risk or add a treatment action. The tool to create a treatment task is visible when
the token can read Tasks and use `risk.create_task`. See [MCP server](mcp.md).
