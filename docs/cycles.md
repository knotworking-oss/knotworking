# Cycles

Enable `cycles` alongside `tasks` in `KNOTWORKING_MODULES` and in the workspace's module settings. Access follows the workspace role by default. Cycles readers can see planning and reports for enabled teams. Changing a task's cycle or point estimate requires write access to Cycles and Tasks. Cadence changes require an owner or admin with Cycles manage access.

## Set up a team

Open **Settings → Teams**, select a team, and enable **Cycles** in **Planner features**. Save a cycle length of 7–42 calendar days under **Cycle cadence**. Knotworking creates a current cycle beginning today and one upcoming cycle. Later cadence changes apply as new cycles are generated. Each cycle keeps its original date range and estimate scale. The last displayed day is inclusive. The API's `endsOn` boundary is exclusive.

Enable **Point estimates** for the team to choose a scale other than minutes. Fibonacci uses 1, 2, 3, 5, 8, 13 and 21. Linear uses 1–10. T-shirt sizes use XS, S, M, L and XL with ordinal weights 1–5. Point values are stored separately from minute estimates. The cycle's scale controls input options and reporting units. Review point values when changing scales. Values outside the cycle’s scale are treated as unestimated. Time still compares tracked time against the existing minute estimate.

## Plan and roll over work

Open **Cycles** and choose a team and cycle. The backlog shows open tasks without a cycle. Drag tasks between the columns or use **Commit** and **Return to backlog**. Choose the upcoming cycle to plan ahead. Edit estimates in either lane or on the task page. In task lists and saved views, the **Cycle** filter accepts a cycle or **No cycle**. Sharing a view with a cycle filter requires Cycles read access for its audience.

The server checks cadence once per minute. At the workspace-local day boundary, open tasks from an ended cycle move into the active cycle. Completed and canceled tasks stay with their original cycle. Reopened tasks from an ended cycle are picked up on the next sweep. A long outage can leave gaps in the calendar. The next sweep resumes the cadence and moves outstanding work into the current cycle. Each rollover is recorded in task activity. Turning off Cycles for a team or archiving it pauses scheduling and hides its cycles. Restoring the team or feature resumes scheduling.

## Read a report

Planned work is the sum and count of tasks committed as of the report cutoff. Completed work counts tasks in that set whose completion occurred during the cycle. The daily burndown shows end-of-day open estimates, with the current day shown to date. It reflects scope and estimate changes, so it can rise when work is added. Unestimated tasks contribute to task counts. Reports for ended cycles use the end boundary, so later task edits and rollover do not change the underlying history.

Velocity uses completed estimates from the five most recent closed cycles, using samples with estimates and the same scale and duration. The report shows the sample size. Historical charts start with activity recorded after Cycles is configured. Earlier cycles are available with **Load earlier cycles**.

## API and sync

- `GET /cycles/:teamId/reports?limit=5&before=<cycle number>` returns paginated reports and recent velocity. API tokens need Tasks and Cycles read access. MCP exposes the same read through `list_cycle_reports`.
- `PUT /cycles/:teamId/settings` accepts `cadenceDays` and `estimateScale`. A signed-in administrator configures cadence.
- `PATCH /cycles/:teamId/tasks/:taskId` accepts `cycleId`, `expectedCycleId` and `estimatePoints`. Supply the current cycle as `expectedCycleId` for a membership change. Use null to return work to backlog. A conflicting move returns 409. This route requires a signed-in person.
- `GET /tasks` accepts `cycleId` in the shared filter expression when the reader can use Cycles. Cycle headers and settings join bootstrap and sync. Task membership and point values are masked for readers without Cycles access. Cycle history is read through the report and task activity endpoints.

With Tasks, Cycles and Dashboards read access, use the **Cycle** dimension in the Tasks dataset
to group or filter delivery metrics by the task's current cycle. For historical planned vs.
completed estimates and rollover-aware membership, use the cycle reports described above.
See [Task delivery reporting](modules.md#task-delivery-reporting) for metric definitions.
